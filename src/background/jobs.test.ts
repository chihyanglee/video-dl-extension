import { describe, it, expect, beforeEach } from 'vitest';
import type { Detection, JobPhase, JobProgress } from '../shared/types';
import { clearJobs, createJob, isSaved, markQueued, recordProgress, renameJob, withProgress } from './jobs';

let data: Record<string, any>;

beforeEach(() => {
  data = {};
  (globalThis as any).chrome = {
    storage: { session: {
      get: async (k: string | null) => (k === null ? { ...data } : { [k]: data[k] }),
      set: async (obj: Record<string, unknown>) => { Object.assign(data, obj); },
      remove: async (k: string) => { delete data[k]; },
    } },
  };
});

const det = (id: string): Detection => ({
  id, tabId: 1, manifestUrl: `u${id}`, pageUrl: '', pageTitle: '', kind: 'media',
  variants: [], encryption: 'none', live: false, supported: true, headers: {}, detectedAt: 0,
});

const progress = (phase: JobPhase, extra: Partial<JobProgress> = {}): JobProgress => ({
  jobId: 'j1', detectionId: 'a', phase, ...extra,
});

describe('withProgress', () => {
  const record = (p: JobProgress) => ({ detection: det('a'), progress: p, startedAt: 0 });

  it('replaces a running job’s progress when the phase or percent moves', () => {
    const at = record(progress('segments', { percent: 10, fetched: 1 }));
    expect(withProgress(at, progress('segments', { percent: 11 }))?.progress.percent).toBe(11);
    expect(withProgress(at, progress('remux', { percent: 10 }))?.progress.phase).toBe('remux');
    expect(withProgress(at, progress('segments', { percent: 10, fetched: 2 }))).toBeUndefined();
  });

  it('counts a changed byte count as movement (a file of unknown size)', () => {
    const at = record(progress('saving', { percent: 0, received: 1000 }));
    expect(withProgress(at, progress('saving', { percent: 0, received: 2000 }))?.progress.received).toBe(2000);
    expect(withProgress(at, progress('saving', { percent: 0, received: 1000 }))).toBeUndefined();
  });

  it('ignores another job and a missing record', () => {
    expect(withProgress(record(progress('remux')), progress('done', { jobId: 'old' }))).toBeUndefined();
    expect(withProgress(undefined, progress('done'))).toBeUndefined();
  });

  it('keeps the first terminal progress', () => {
    const done = record(progress('done', { percent: 100 }));
    expect(withProgress(done, progress('segments', { percent: 50 }))).toBeUndefined();
    expect(withProgress(done, progress('error'))).toBeUndefined();
  });
});

describe('job records', () => {
  const phase = () => data['job:a']?.progress.phase;

  it('does not let "queued" overwrite progress that arrived first', async () => {
    await createJob(det('a'), 'j1');
    // Not awaited one by one: writes apply in call order.
    await Promise.all([recordProgress(progress('manifest', { percent: 1 })), markQueued('a', 'j1')]);
    expect(phase()).toBe('manifest');
    await createJob(det('a'), 'j2');
    await markQueued('a', 'j1'); // an older job's
    expect(phase()).toBe('preparing');
    await markQueued('a', 'j2');
    expect(phase()).toBe('queued');
  });

  it('renames the snapshot, and only an existing one', async () => {
    await renameJob('a', 'x');
    expect(data).toEqual({});
    await createJob(det('a'), 'j1');
    await renameJob('a', 'x');
    expect(data['job:a'].detection.customName).toBe('x');
  });

  it('still counts a job as saved after a late failure report', async () => {
    await createJob(det('a'), 'j1');
    expect(await isSaved('a', 'j1')).toBe(false);
    // Queued together: the answer comes after the writes ahead of it.
    const [, , saved] = await Promise.all([
      recordProgress(progress('done')),
      recordProgress(progress('error', { error: 'watchdog' })),
      isSaved('a', 'j1'),
    ]);
    expect(saved).toBe(true);
    expect(phase()).toBe('done');
    expect(await isSaved('a', 'older-job')).toBe(false);
  });

  it('clears finished jobs only', async () => {
    await createJob(det('a'), 'j1');
    await createJob(det('b'), 'j2');
    await createJob(det('c'), 'j3');
    await recordProgress(progress('done'));
    await recordProgress(progress('error', { detectionId: 'c', jobId: 'j3' }));
    data['detections:1'] = [];
    await clearJobs('b'); // running: stays
    await clearJobs('a');
    expect(Object.keys(data).sort()).toEqual(['detections:1', 'job:b', 'job:c']);
    await clearJobs();
    expect(Object.keys(data).sort()).toEqual(['detections:1', 'job:b']);
  });
});
