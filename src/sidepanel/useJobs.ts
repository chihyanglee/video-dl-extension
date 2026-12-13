import { useCallback, useEffect, useRef, useState } from 'react';
import { fileExt } from '../shared/file';
import { onMessage, send } from '../shared/messages';
import { jobDir, removeJobFiles } from '../shared/jobFiles';
import { refererFor, withRefererRule } from '../shared/request';
import {
  isTerminal,
  type Detection,
  type DownloadJob,
  type JobProgress,
  type JobSource,
  type StreamId,
  type Variant,
} from '../shared/types';

// Downloads as the panel sees them. Two kinds of job share one shape:
//   • HLS / DASH — run in the offscreen document; we send START_DOWNLOAD and
//     follow its JOB_PROGRESS broadcasts.
//   • direct files — no ffmpeg needed, so they run right here (saveFile).
// A detection has at most one job at a time, so jobs are keyed by detection id.

// How long an offscreen job may stay silent before we check on the document.
const WATCHDOG_MS = 2_000;

export interface Job {
  progress: JobProgress;
  /**
   * The detection as it was when the download started. Jobs outlive the tab's
   * detection list (replaced on every tab switch / navigation), so the
   * Downloads section can always render from this. Absent only when the panel
   * was opened while a job was already running.
   */
  detection?: Detection;
}

function sanitizeFilename(name: string): string {
  return (name || 'video').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}


/**
 * Download a direct file: fetch it with the page's Referer and stream it to a
 * file on disk (shared/jobFiles.ts), which the service worker then has Chrome
 * copy into Downloads. Not chrome.downloads on the URL itself: many CDNs check
 * the Referer, and no declarativeNetRequest rule applies to the download
 * manager's requests (measured in Chrome 159), so it would get a 403.
 */
async function saveFile(
  det: Detection,
  jobId: string,
  filename: string,
  signal: AbortSignal,
  onPercent: (percent: number) => void,
): Promise<void> {
  try {
    // The extension sets the File's MIME type; Chrome renames a typeless download to .txt.
    const name = `file${filename.slice(filename.lastIndexOf('.'))}`;
    const file = await (await jobDir(jobId)).getFileHandle(name, { create: true });
    await withRefererRule(det.manifestUrl, refererFor(det), async () => {
      const res = await fetch(det.manifestUrl, { credentials: 'include', signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || 0;
      let received = 0;
      let last = -1;
      const progress = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          received += chunk.length;
          const percent = total ? Math.round((received / total) * 100) : 0;
          if (percent !== last) onPercent((last = percent));
          out.enqueue(chunk);
        },
      });
      await res.body.pipeThrough(progress).pipeTo(await file.createWritable());
    });
    const url = URL.createObjectURL(await file.getFile());
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const saved = await send({ type: 'SAVE_JOB_OUTPUT', url, filename, jobId });
    if (!saved?.ok) throw new Error(saved?.error ?? 'download failed');
  } catch (e) {
    await removeJobFiles(jobId); // once saved, the service worker deletes them
    throw e;
  }
}

export function useJobs() {
  const [jobs, setJobs] = useState<Record<StreamId, Job>>({});
  const fileJobs = useRef(new Map<string, AbortController>()); // running direct-file jobs
  const cancelling = useRef(new Set<string>()); // offscreen jobs the user cancelled

  const report = useCallback((progress: JobProgress) => {
    // A cancel sent before the offscreen document had the job reached nobody.
    // Any sign of life from the job means it can be heard now: say it again.
    if (cancelling.current.has(progress.jobId)) {
      if (isTerminal(progress.phase)) cancelling.current.delete(progress.jobId);
      else void send({ type: 'CANCEL_DOWNLOAD', jobId: progress.jobId });
    }
    setJobs((prev) => {
      const current = prev[progress.detectionId];
      // A late message from a job this row has since replaced.
      if (current && current.progress.jobId !== progress.jobId) return prev;
      // The service worker's "accepted" can arrive after the job's first progress.
      if (progress.phase === 'queued' && current?.progress.phase !== 'preparing') return prev;
      return { ...prev, [progress.detectionId]: { ...current, progress } };
    });
  }, []);

  useEffect(
    () =>
      onMessage((msg) => {
        if (msg.type === 'JOB_PROGRESS') report(msg.progress);
        return undefined;
      }),
    [report],
  );

  const start = useCallback(
    (det: Detection, variant: Variant | undefined) => {
      const jobId = crypto.randomUUID(); // also names the job's directory on disk
      const id = { jobId, detectionId: det.id };
      const baseName = sanitizeFilename(det.customName ?? det.pageTitle);
      const begin = (phase: 'preparing' | 'saving'): void =>
        setJobs((prev) => ({ ...prev, [det.id]: { detection: det, progress: { ...id, phase } } }));

      if (det.kind === 'file') {
        begin('saving');
        const controller = new AbortController();
        fileJobs.current.set(jobId, controller);
        const filename = `${baseName}.${fileExt(det.manifestUrl) ?? 'mp4'}`;
        saveFile(det, jobId, filename, controller.signal, (percent) => report({ ...id, phase: 'saving', percent }))
          .then(
            () => report({ ...id, phase: 'done', percent: 100 }),
            (e) =>
              report(
                controller.signal.aborted
                  ? { ...id, phase: 'cancelled' }
                  : { ...id, phase: 'error', error: String(e) },
              ),
          )
          .finally(() => fileJobs.current.delete(jobId));
        return;
      }

      begin('preparing');
      const source: JobSource =
        det.kind === 'dash'
          ? { type: 'dash', mpdUrl: det.manifestUrl, videoRepId: variant?.repId ?? '' }
          : {
              type: 'hls',
              mediaPlaylistUrl: variant?.url ?? det.manifestUrl,
              audioPlaylistUrl: variant?.audioUrl ?? det.audioUrl,
            };
      const job: DownloadJob = { ...id, source, headers: det.headers, filename: `${baseName}.mp4` };
      void send({ type: 'START_DOWNLOAD', job }).then((reply) => {
        if (reply?.ok) report({ ...id, phase: 'queued' });
        else report({ ...id, phase: 'error', error: reply?.error ?? 'Could not start the download' });
      });
    },
    [report],
  );

  const cancel = useCallback((jobId: string) => {
    const fileJob = fileJobs.current.get(jobId);
    if (fileJob) return fileJob.abort();
    cancelling.current.add(jobId);
    void send({ type: 'CANCEL_DOWNLOAD', jobId }); // the offscreen document has it (see report)
  }, []);

  // The offscreen document can die mid-job (out of memory on a huge stream),
  // and then nothing ever reports the job's end. Once its jobs have been silent
  // for a while, check that the document still exists; if not, fail them.
  useEffect(() => {
    const atRisk = Object.values(jobs)
      .map((job) => job.progress)
      .filter((p) => !isTerminal(p.phase) && p.phase !== 'preparing' && !fileJobs.current.has(p.jobId));
    if (!atRisk.length) return;
    const timer = setInterval(async () => {
      const docs = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      });
      if (docs.length) return;
      for (const { jobId, detectionId } of atRisk) {
        const progress: JobProgress = {
          jobId,
          detectionId,
          phase: 'error',
          error: 'The download stopped unexpectedly (possibly out of memory)',
        };
        report(progress);
        void send({ type: 'JOB_PROGRESS', progress }); // the service worker cleans up after the job
      }
    }, WATCHDOG_MS);
    return () => clearInterval(timer); // every progress update restarts the wait
  }, [jobs, report]);

  /** Forget finished jobs: one detection's, or all of them. Running jobs stay. */
  const clear = useCallback((detectionId?: StreamId) => {
    setJobs((prev) =>
      Object.fromEntries(
        Object.entries(prev).filter(
          ([id, job]) =>
            !isTerminal(job.progress.phase) || (detectionId !== undefined && id !== detectionId),
        ),
      ),
    );
  }, []);

  /** Carry a rename into the job's snapshot, so "download again" uses the new name. */
  const rename = useCallback((detectionId: StreamId, name: string) => {
    setJobs((prev) => {
      const job = prev[detectionId];
      if (!job?.detection) return prev;
      return { ...prev, [detectionId]: { ...job, detection: { ...job.detection, customName: name } } };
    });
  }, []);

  return { jobs, start, cancel, clear, rename };
}
