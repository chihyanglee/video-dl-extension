import { describe, it, expect } from 'vitest';
import { isDeadWithoutOffscreen, overlayJobs } from './jobState';
import type { Detection, JobPhase, JobRecord } from './types';

const record = (phase: JobPhase, jobId = 'j1'): JobRecord => ({
  detection: {} as Detection,
  progress: { jobId, detectionId: 'a', phase },
  startedAt: 1_000,
});

describe('isDeadWithoutOffscreen', () => {
  it('never fails a finished job', () => {
    for (const phase of ['done', 'error', 'cancelled'] as const) {
      expect(isDeadWithoutOffscreen(record(phase), 1e9)).toBe(false);
    }
  });

  it('fails a job the offscreen document had', () => {
    expect(isDeadWithoutOffscreen(record('queued'), 1_000)).toBe(true);
    expect(isDeadWithoutOffscreen(record('remux'), 1_000)).toBe(true);
  });

  it('gives a start 20 s', () => {
    expect(isDeadWithoutOffscreen(record('preparing'), 21_000)).toBe(false);
    expect(isDeadWithoutOffscreen(record('preparing'), 21_001)).toBe(true);
  });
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
