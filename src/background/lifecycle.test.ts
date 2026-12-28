import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { jobDir } from '../shared/jobFiles';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { Detection, DownloadJob, JobPhase, JobRecord } from '../shared/types';
import { checkJobs, downloadEnded, jobProgress, saveJobOutput, startJob } from './lifecycle';

let browser: ReturnType<typeof installFakeBrowser>;

beforeEach(() => {
  browser = installFakeBrowser();
  browser.respond = () => ({ ok: true }); // an offscreen document that acks
});

afterEach(() => {
  vi.useRealTimers();
});

const det: Detection = {
  id: 'a', tabId: 1, manifestUrl: 'https://cdn.example/v.m3u8', pageUrl: '', pageTitle: '', kind: 'media',
  variants: [], encryption: 'none', live: false, supported: true, headers: {}, detectedAt: 0,
};

const job: DownloadJob = {
  jobId: 'j1',
  detectionId: 'a',
  source: { type: 'hls', mediaPlaylistUrl: det.manifestUrl },
  headers: { referer: 'https://page.example/' },
  filename: 'v.mp4',
};

const record = () => browser.session['job:a'] as JobRecord | undefined;
const phase = () => record()?.progress.phase;
const links = () => Object.keys(browser.session).filter((k) => !k.startsWith('job:'));
const report = (p: JobPhase, error?: string) => jobProgress({ jobId: 'j1', detectionId: 'a', phase: p, error });

/** A job the offscreen document is running, with its files. */
async function running(): Promise<void> {
  await startJob(job, det);
  await jobDir(job.jobId);
  await report('remux');
}

describe('start', () => {
  it('records the job, sets its Referer rule and hands it over', async () => {
    const phases: unknown[] = [];
    chrome.storage.session.onChanged.addListener((c) => phases.push((c['job:a']?.newValue as JobRecord).progress.phase));
    await startJob(job, det);

    expect(phases).toEqual(['preparing', 'queued']);
    expect(browser.hasDocument).toBe(true);
    expect(browser.sent).toEqual([{ type: 'OFFSCREEN_START', job }]);
    expect(browser.rules()).toHaveLength(1);
    expect(browser.rules()[0].condition.urlFilter).toBe('||cdn.example');
    expect(browser.rules()[0].action.requestHeaders?.[0].value).toBe('https://page.example/');
  });

  it('sets no rule for a job without a Referer', async () => {
    await startJob({ ...job, headers: {} }, det);
    expect(browser.rules()).toEqual([]);
    expect(phase()).toBe('queued');
  });

  it('fails the job when the offscreen document never acks', async () => {
    vi.useFakeTimers();
    browser.respond = () => undefined;
    const failure = expect(startJob(job, det)).rejects.toThrow('did not respond');
    await vi.runAllTimersAsync();
    await failure;

    expect(phase()).toBe('error');
    expect(record()?.progress.error).toContain('did not respond');
    expect(browser.rules()).toEqual([]);
  });
});

describe('end', () => {
  it('releases a failed job', async () => {
    await running();
    await report('error', 'HTTP 404');

    expect(phase()).toBe('error');
    expect(browser.rules()).toEqual([]);
    expect(browser.jobDirs()).toEqual([]);
  });

  it('keeps a finished job’s files until its download ends', async () => {
    await running();
    const id = await saveJobOutput('blob:x', 'v.mp4', 'j1');
    await report('done');

    expect(browser.rules()).toEqual([]);
    expect(browser.jobDirs()).toEqual(['j1']);
    expect(links()).toHaveLength(1);

    await downloadEnded(id);
    expect(browser.jobDirs()).toEqual([]);
    expect(links()).toEqual([]);
    expect(phase()).toBe('done');
  });

  it('keeps the files when "error" follows "done"', async () => {
    await running();
    await report('done');
    await report('error', 'late');

    expect(phase()).toBe('done');
    expect(browser.jobDirs()).toEqual(['j1']);
  });

  it('keeps the files when "done" follows "error"', async () => {
    await running();
    // The failure is on record with the output still there.
    await report('error', 'first');
    await jobDir('j1');
    await report('done');

    expect(phase()).toBe('error');
    expect(browser.jobDirs()).toEqual(['j1']);
  });

  it('removes the files of a download already over when it was saved', async () => {
    await running();
    browser.downloadState = 'complete';
    await saveJobOutput('blob:x', 'v.mp4', 'j1');

    expect(browser.jobDirs()).toEqual([]);
    expect(links()).toEqual([]);
  });

  it('ignores a download that is not a job’s', async () => {
    await running();
    await saveJobOutput('blob:x', 'v.mp4', 'j1');
    const before = structuredClone(browser.session);
    await downloadEnded(99);

    expect(browser.session).toEqual(before);
    expect(browser.jobDirs()).toEqual(['j1']);
  });
});

describe('dead-job check', () => {
  const rulesAndFiles = () => [browser.rules().length, browser.jobDirs().length];

  it('fails and releases a job left without an offscreen document', async () => {
    await running();
    browser.hasDocument = false;
    await checkJobs();

    expect(record()?.progress).toMatchObject({
      jobId: 'j1',
      phase: 'error',
      error: 'The download stopped unexpectedly (possibly out of memory)',
    });
    expect(rulesAndFiles()).toEqual([0, 0]);
  });

  it('gives a start 20 s', async () => {
    vi.useFakeTimers();
    browser.respond = () => new Promise(() => void 0); // stuck mid-start
    void startJob(job, det);
    await vi.advanceTimersByTimeAsync(0);
    await jobDir('j1');
    browser.hasDocument = false;

    await vi.advanceTimersByTimeAsync(20_000);
    await checkJobs();
    expect(phase()).toBe('preparing');
    expect(rulesAndFiles()).toEqual([1, 1]);

    await vi.advanceTimersByTimeAsync(1);
    await checkJobs();
    expect(phase()).toBe('error');
    expect(rulesAndFiles()).toEqual([0, 0]);
  });

  it('does not judge a job that started during the check', async () => {
    await startJob(job, det);
    browser.session['job:a'] = { ...record()!, progress: { jobId: 'j1', detectionId: 'a', phase: 'preparing' } };
    // Queued only after the records were read: its document may be newer too.
    chrome.offscreen.hasDocument = async () => {
      await report('queued');
      return false;
    };
    await checkJobs();

    expect(phase()).toBe('queued');
    expect(browser.rules()).toHaveLength(1);
  });

  it('leaves jobs alone while the document exists', async () => {
    await running();
    await checkJobs();

    expect(phase()).toBe('remux');
    expect(rulesAndFiles()).toEqual([1, 1]);
  });

  it('leaves a finished job alone', async () => {
    await running();
    await report('done');
    browser.hasDocument = false;
    await checkJobs();

    expect(phase()).toBe('done');
    expect(browser.jobDirs()).toEqual(['j1']);
  });
});
