import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fileExt } from '../shared/file';
import { onMessage, send } from '../shared/messages';
import { isDeadWithoutOffscreen, overlayJobs } from '../shared/jobState';
import { refererFor } from '../shared/request';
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

// Downloads as the panel sees them. Every job runs in the offscreen document and
// outlives this panel: we send START_DOWNLOAD and follow the records the service
// worker keeps in storage.session (background/jobs.ts).
// A detection has at most one job at a time, so jobs are keyed by detection id.

// How long a job may stay silent before we check on the offscreen document.
const WATCHDOG_MS = 2_000;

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
  // This panel's own entries: starts that have no record yet (so the row reacts
  // to the click at once).
  const [local, setLocal] = useState<Record<StreamId, Job>>({});
  const cancelling = useRef(new Set<string>()); // jobs the user cancelled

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
      setLocal((prev) => ({ ...prev, [det.id]: { detection: det, progress: { ...id, phase: 'preparing' } } }));
      let source: JobSource;
      let { headers } = det;
      let ext = 'mp4';
      if (det.kind === 'file') {
        source = { type: 'file', url: det.manifestUrl };
        headers = { ...headers, referer: refererFor(det) }; // the page stands in for a missing one
        ext = fileExt(det.manifestUrl) ?? ext;
      } else if (det.kind === 'dash') {
        source = { type: 'dash', mpdUrl: det.manifestUrl, videoRepId: variant?.repId ?? '' };
      } else {
        source = {
          type: 'hls',
          mediaPlaylistUrl: variant?.url ?? det.manifestUrl,
          audioPlaylistUrl: variant?.audioUrl ?? det.audioUrl,
        };
      }
      const job: DownloadJob = { ...id, source, headers, filename: `${baseName}.${ext}` };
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
