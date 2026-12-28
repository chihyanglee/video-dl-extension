import { describe, it, expect, beforeEach } from 'vitest';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { Detection, JobPhase, JobProgress, JobRecord } from '../shared/types';
import {
  clearJobs,
  createJob,
  isDeadWithoutOffscreen,
  markQueued,
  recordProgress,
  renameJob,
  withProgress,
} from './jobs';

let data: Record<string, any>;

beforeEach(() => {
  data = installFakeBrowser().session;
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

describe('isDeadWithoutOffscreen', () => {
  const record = (phase: JobPhase): JobRecord => ({
    detection: det('a'),
    progress: progress(phase),
    startedAt: 1_000,
  });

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

  it('says which phase the job ended up in', async () => {
    expect(await recordProgress(progress('done'))).toBeUndefined();
    await createJob(det('a'), 'j1');
    // Queued together: each answer comes after the writes ahead of it.
    const answers = await Promise.all([
      recordProgress(progress('remux')),
      recordProgress(progress('done')),
      recordProgress(progress('error', { error: 'late' })),
      recordProgress(progress('error', { jobId: 'older-job' })),
    ]);
    expect(answers).toEqual(['remux', 'done', 'done', undefined]);
    expect(phase()).toBe('done');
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
