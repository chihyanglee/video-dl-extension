import { detectionIdOfJobKey, jobKey } from '../shared/storage';
import { isTerminal, type Detection, type JobProgress, type JobRecord, type StreamId } from '../shared/types';

// Download job records in chrome.storage.session, one key per detection: a
// download outlives the side panel that started it. Like store.ts, this module
// is the only writer and a write is the change notification.

async function getJob(detectionId: StreamId): Promise<JobRecord | undefined> {
  const key = jobKey(detectionId);
  return (await chrome.storage.session.get(key))[key] as JobRecord | undefined;
}

const chains = new Map<StreamId, Promise<unknown>>();

/**
 * Atomically read, transform and write one job record. `mutate` returns the
 * next record, null to remove it, or undefined for "no change". Calls are
 * applied in the order they were made. Decide inside `mutate`, never on a
 * record read earlier.
 */
export function mutateJob(
  detectionId: StreamId,
  mutate: (record: JobRecord | undefined) => JobRecord | null | undefined,
): Promise<void> {
  const run = async (): Promise<void> => {
    const next = mutate(await getJob(detectionId));
    if (next === undefined) return;
    const key = jobKey(detectionId);
    if (next) await chrome.storage.session.set({ [key]: next });
    else await chrome.storage.session.remove(key);
  };
  const result = (chains.get(detectionId) ?? Promise.resolve()).then(run, run);
  chains.set(detectionId, result.catch(() => undefined));
  return result;
}

/** The record with `progress` applied, or undefined if it must not replace what is stored. */
export function withProgress(record: JobRecord | undefined, progress: JobProgress): JobRecord | undefined {
  // Gone, or replaced by a newer job for the same stream.
  if (!record || record.progress.jobId !== progress.jobId) return undefined;
  const { phase, percent, received } = record.progress;
  // The first end wins: a late segment, or the panel's watchdog acting on a
  // record it read just before the job's "done", must not undo it.
  if (isTerminal(phase)) return undefined;
  // Spare a write per segment when nothing visible moved. (A file of unknown
  // size moves only in `received`.)
  if (phase === progress.phase && percent === progress.percent && received === progress.received) return undefined;
  return { ...record, progress };
}

/** A new job replaces whatever this detection had. */
export function createJob(detection: Detection, jobId: string): Promise<void> {
  const progress: JobProgress = { jobId, detectionId: detection.id, phase: 'preparing' };
  return mutateJob(detection.id, () => ({ detection, progress, startedAt: Date.now() }));
}

export function recordProgress(progress: JobProgress): Promise<void> {
  return mutateJob(progress.detectionId, (record) => withProgress(record, progress));
}

/** Whether this job is recorded as saved. Read in turn, after the writes already queued. */
export async function isSaved(detectionId: StreamId, jobId: string): Promise<boolean> {
  let saved = false;
  await mutateJob(detectionId, (record) => {
    saved = record?.progress.jobId === jobId && record.progress.phase === 'done';
    return undefined;
  });
  return saved;
}

/** The offscreen document took the job. Its first progress may have got here first. */
export function markQueued(detectionId: StreamId, jobId: string): Promise<void> {
  return mutateJob(detectionId, (record) =>
    record?.progress.phase === 'preparing'
      ? withProgress(record, { jobId, detectionId, phase: 'queued' })
      : undefined,
  );
}

export function renameJob(detectionId: StreamId, customName: string): Promise<void> {
  return mutateJob(detectionId, (record) =>
    record ? { ...record, detection: { ...record.detection, customName } } : undefined,
  );
}

/** Forget finished jobs: one detection's, or all of them. Running jobs stay. */
export async function clearJobs(detectionId?: StreamId): Promise<void> {
  const ids =
    detectionId !== undefined
      ? [detectionId]
      : Object.keys(await chrome.storage.session.get(null)).flatMap((k) => detectionIdOfJobKey(k) ?? []);
  await Promise.all(
    ids.map((id) =>
      mutateJob(id, (record) => (record && isTerminal(record.progress.phase) ? null : undefined)),
    ),
  );
}
