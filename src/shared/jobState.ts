import type { JobRecord, JobProgress, Detection, StreamId } from './types';

// The side panel's decisions about job records, kept pure.

interface Entry {
  progress: JobProgress;
  detection?: Detection;
}

/** Stored records under the panel's own entries (just-clicked starts). */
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
