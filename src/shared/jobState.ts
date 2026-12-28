import { isTerminal, type JobRecord, type JobProgress, type Detection, type StreamId } from './types';

// The side panel's decisions about job records, kept pure.

/** How long a start may sit in "preparing" before no offscreen document means it died. */
const PREPARING_TIMEOUT_MS = 20_000;

/** Whether, with no offscreen document around, this job can no longer end by itself. */
export function isDeadWithoutOffscreen({ progress, startedAt }: JobRecord, now: number): boolean {
  if (isTerminal(progress.phase)) return false;
  // Still starting: the document may not exist yet. A service worker that died
  // mid-start would leave it "preparing" for good, hence the limit.
  return progress.phase !== 'preparing' || now - startedAt > PREPARING_TIMEOUT_MS;
}

interface Entry {
  progress: JobProgress;
  detection?: Detection;
}

/** Stored records under the panel's own entries (direct files, just-clicked starts). */
export function overlayJobs(
  stored: Record<StreamId, JobRecord>,
  local: Record<StreamId, Entry>,
): Record<StreamId, Entry> {
  const jobs: Record<StreamId, Entry> = {};
  for (const [id, { detection, progress }] of Object.entries(stored)) jobs[id] = { detection, progress };
  for (const [id, entry] of Object.entries(local)) {
    // Once a job has a record, the record is the truth about it.
    if (jobs[id]?.progress.jobId !== entry.progress.jobId) jobs[id] = entry;
  }
  return jobs;
}
