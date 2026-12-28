import { describe, it, expect } from 'vitest';
import { overlayJobs } from './jobState';
import type { Detection, JobPhase, JobRecord } from './types';

const record = (phase: JobPhase, jobId = 'j1'): JobRecord => ({
  detection: {} as Detection,
  progress: { jobId, detectionId: 'a', phase },
  startedAt: 1_000,
});

describe('overlayJobs', () => {
  const local = (jobId: string) => ({ a: { progress: { jobId, detectionId: 'a', phase: 'preparing' as const } } });

  it('prefers the record of the same job', () => {
    expect(overlayJobs({ a: record('remux') }, local('j1')).a.progress.phase).toBe('remux');
  });

  it('prefers a local entry for a newer job, or with no record', () => {
    expect(overlayJobs({ a: record('done') }, local('j2')).a.progress.jobId).toBe('j2');
    expect(overlayJobs({}, local('j2')).a.progress.jobId).toBe('j2');
  });
});
