import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fileExt } from '../shared/file';
import { onMessage, send } from '../shared/messages';
import { jobDir, removeJobFiles } from '../shared/jobFiles';
import { isDeadWithoutOffscreen, overlayJobs } from '../shared/jobState';
import { refererFor, withRefererRule } from '../shared/request';
import { detectionIdOfJobKey, jobKey } from '../shared/storage';
import {
  isTerminal,
  type Detection,
  type DownloadJob,
  type JobProgress,
  type JobRecord,
  type JobSource,
  type StreamId,
  type Variant,
} from '../shared/types';

// Downloads as the panel sees them. Two kinds of job share one shape:
//   • HLS / DASH — run in the offscreen document and outlive this panel. We send
//     START_DOWNLOAD and follow the records the service worker keeps in
//     storage.session (background/jobs.ts).
//   • direct files — no ffmpeg needed, so they run right here (saveFile), and
//     die with the panel.
// A detection has at most one job at a time, so jobs are keyed by detection id.

// How long an offscreen job may stay silent before we check on the document.
const WATCHDOG_MS = 2_000;
// At most this often is a direct file's byte count re-rendered (~4 per second).
const BYTES_EVERY_MS = 250;

export interface Job {
  progress: JobProgress;
  /**
   * The detection as it was when the download started. Jobs outlive the tab's
   * detection list (replaced on every tab switch / navigation), so the
   * Downloads section can always render from this.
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
  onProgress: (received: number, percent: number) => void,
): Promise<{ received: number; downloadId?: number }> {
  try {
    // The extension sets the File's MIME type; Chrome renames a typeless download to .txt.
    const name = `file${filename.slice(filename.lastIndexOf('.'))}`;
    const file = await (await jobDir(jobId)).getFileHandle(name, { create: true });
    let received = 0;
    await withRefererRule(det.manifestUrl, refererFor(det), async () => {
      const res = await fetch(det.manifestUrl, { credentials: 'include', signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || 0;
      let last = -1;
      let lastAt = 0;
      const progress = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          received += chunk.length;
          const percent = total ? Math.round((received / total) * 100) : 0;
          const now = Date.now();
          // Without a Content-Length the percent stays 0: the bytes are the progress.
          if (percent !== last || now - lastAt >= BYTES_EVERY_MS) {
            lastAt = now;
            onProgress(received, (last = percent));
          }
          out.enqueue(chunk);
        },
      });
      await res.body.pipeThrough(progress).pipeTo(await file.createWritable());
    });
    const url = URL.createObjectURL(await file.getFile());
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const saved = await send({ type: 'SAVE_JOB_OUTPUT', url, filename, jobId });
    if (!saved?.ok) throw new Error(saved?.error ?? 'download failed');
    return { received, downloadId: saved.downloadId };
  } catch (e) {
    await removeJobFiles(jobId); // once saved, the service worker deletes them
    throw e;
  }
}

/** The service worker's job records, by detection id, kept current. */
function useJobRecords(onRecord: (record: JobRecord) => void): Record<StreamId, JobRecord> {
  const [records, setRecords] = useState<Record<StreamId, JobRecord>>({});

  useEffect(() => {
    const changed = new Set<StreamId>(); // newer than what the initial read returns
    const apply = (id: StreamId, record: JobRecord | undefined): void => {
      if (record) onRecord(record);
      setRecords((prev) => {
        const { [id]: _, ...rest } = prev;
        return record ? { ...rest, [id]: record } : rest;
      });
    };
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>): void => {
      for (const [key, change] of Object.entries(changes)) {
        const id = detectionIdOfJobKey(key);
        if (id === undefined) continue;
        changed.add(id);
        apply(id, change.newValue as JobRecord | undefined);
      }
    };
    chrome.storage.session.onChanged.addListener(onChanged);
    void chrome.storage.session.get(null).then((all) => {
      for (const [key, record] of Object.entries(all)) {
        const id = detectionIdOfJobKey(key);
        if (id !== undefined && !changed.has(id)) apply(id, record as JobRecord);
      }
    });
    return () => chrome.storage.session.onChanged.removeListener(onChanged);
  }, [onRecord]);

  return records;
}

export function useJobs() {
  // This panel's own entries: direct-file jobs, and HLS/DASH starts that have no
  // record yet (so the row reacts to the click at once).
  const [local, setLocal] = useState<Record<StreamId, Job>>({});
  const fileJobs = useRef(new Map<string, AbortController>()); // running direct-file jobs
  const cancelling = useRef(new Set<string>()); // offscreen jobs the user cancelled

  /** Change this panel's entry for a job, unless a newer job has its row. */
  const update = useCallback((progress: JobProgress) => {
    setLocal((prev) => {
      const current = prev[progress.detectionId];
      if (current?.progress.jobId !== progress.jobId) return prev;
      return { ...prev, [progress.detectionId]: { ...current, progress } };
    });
  }, []);

  // A cancel sent before the offscreen document had the job reached nobody.
  // Any sign of life from the job means it can be heard now: say it again.
  const heard = useCallback(({ jobId, phase }: JobProgress) => {
    if (!cancelling.current.has(jobId)) return;
    if (isTerminal(phase)) cancelling.current.delete(jobId);
    else void send({ type: 'CANCEL_DOWNLOAD', jobId });
  }, []);

  const onRecord = useCallback(
    ({ progress }: JobRecord) => {
      heard(progress);
      // The record takes over from the optimistic entry.
      setLocal((prev) => {
        if (prev[progress.detectionId]?.progress.jobId !== progress.jobId) return prev;
        const { [progress.detectionId]: _, ...rest } = prev;
        return rest;
      });
    },
    [heard],
  );
  const records = useJobRecords(onRecord);
  const jobs: Record<StreamId, Job> = useMemo(() => overlayJobs(records, local), [records, local]);

  useEffect(
    () =>
      onMessage((msg) => {
        if (msg.type === 'JOB_PROGRESS') heard(msg.progress);
        return undefined;
      }),
    [heard],
  );

  const start = useCallback(
    (det: Detection, variant: Variant | undefined) => {
      const jobId = crypto.randomUUID(); // also names the job's directory on disk
      const id = { jobId, detectionId: det.id };
      const baseName = sanitizeFilename(det.customName ?? det.pageTitle);
      const begin = (phase: 'preparing' | 'saving'): void =>
        setLocal((prev) => ({ ...prev, [det.id]: { detection: det, progress: { ...id, phase } } }));

      if (det.kind === 'file') {
        begin('saving');
        const controller = new AbortController();
        fileJobs.current.set(jobId, controller);
        const filename = `${baseName}.${fileExt(det.manifestUrl) ?? 'mp4'}`;
        saveFile(det, jobId, filename, controller.signal, (received, percent) =>
          update({ ...id, phase: 'saving', received, percent }),
        )
          .then(
            (saved) => update({ ...id, phase: 'done', percent: 100, ...saved }),
            (e) =>
              update(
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
      void send({ type: 'START_DOWNLOAD', job, detection: det }).then(async (reply) => {
        if (reply?.ok) return;
        // With a record, the service worker has put the failure there (or the
        // watchdog will). Without one, only this panel knows about the job.
        const key = jobKey(det.id);
        const record = (await chrome.storage.session.get(key))[key] as JobRecord | undefined;
        if (record?.progress.jobId === jobId) return;
        update({ ...id, phase: 'error', error: reply?.error ?? 'Could not start the download' });
      });
    },
    [update],
  );

  const cancel = useCallback((jobId: string) => {
    const fileJob = fileJobs.current.get(jobId);
    if (fileJob) return fileJob.abort();
    cancelling.current.add(jobId);
    void send({ type: 'CANCEL_DOWNLOAD', jobId }); // the offscreen document has it (see heard)
  }, []);

  // The offscreen document can die mid-job (out of memory on a huge stream),
  // and then nothing ever reports the job's end. Once its jobs have been silent
  // for a while, check that the document still exists; if not, fail them. Only
  // the service worker's record says how: it ignores this for a job that ended.
  useEffect(() => {
    const running = Object.values(records).filter((r) => !isTerminal(r.progress.phase));
    if (!running.length) return;
    const timer = setInterval(async () => {
      const docs = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      });
      if (docs.length) return;
      for (const record of running) {
        if (!isDeadWithoutOffscreen(record, Date.now())) continue;
        const { jobId, detectionId } = record.progress;
        cancelling.current.delete(jobId);
        void send({
          type: 'JOB_PROGRESS',
          progress: {
            jobId,
            detectionId,
            phase: 'error',
            error: 'The download stopped unexpectedly (possibly out of memory)',
          },
        });
      }
    }, WATCHDOG_MS);
    return () => clearInterval(timer); // every record update restarts the wait
  }, [records]);

  /** Forget finished jobs: one detection's, or all of them. Running jobs stay. */
  const clear = useCallback((detectionId?: StreamId) => {
    setLocal((prev) =>
      Object.fromEntries(
        Object.entries(prev).filter(
          ([id, job]) =>
            !isTerminal(job.progress.phase) || (detectionId !== undefined && id !== detectionId),
        ),
      ),
    );
    void send({ type: 'CLEAR_JOBS', detectionId });
  }, []);

  /** Carry a rename into this panel's snapshot, so "download again" uses the new
   *  name. (The service worker does the same for the job's record.) */
  const rename = useCallback((detectionId: StreamId, name: string) => {
    setLocal((prev) => {
      const job = prev[detectionId];
      if (!job?.detection) return prev;
      return { ...prev, [detectionId]: { ...job, detection: { ...job.detection, customName: name } } };
    });
  }, []);

  return { jobs, start, cancel, clear, rename };
}
