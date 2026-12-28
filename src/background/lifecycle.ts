import { hashId } from '../shared/hash';
import { removeJobFiles } from '../shared/jobFiles';
import { send } from '../shared/messages';
import { addRefererRule, hostFilter, removeRefererRule } from '../shared/request';
import { savingKey } from '../shared/storage';
import { isTerminal, type Detection, type DownloadJob, type JobPhase, type JobProgress } from '../shared/types';
import { createJob, failIfDead, getJobs, markQueued, recordProgress } from './jobs';

// A download job from start to release. Outside its record (jobs.ts) a job
// holds a Referer rule, files on disk and, while Chrome copies the output, a
// link from the download id; all three are made and released here. The worker
// can be stopped at any point, so nothing about a job is kept in memory.

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
let creating: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
      justification: 'Download video files and HLS/DASH streams; remux streams to MP4 with ffmpeg.wasm.',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

// The Referer rule for a job gets its id from the job id, so it can be removed
// when the job ends without having remembered anything in between.
const jobRuleId = (jobId: string): number => 1 + parseInt(hashId(jobId).slice(0, 7), 16);

// --- Start ---

async function dispatch(job: DownloadJob): Promise<void> {
  // The offscreen document can't use declarativeNetRequest, so the Referer
  // rewrite its fetches need (shared/request.ts) is installed here, for the
  // manifest's (or direct file's) host, until the job's terminal JOB_PROGRESS.
  const { source } = job;
  const url =
    source.type === 'hls' ? source.mediaPlaylistUrl : source.type === 'dash' ? source.mpdUrl : source.url;
  const { referer } = job.headers;
  if (referer) {
    await addRefererRule(hostFilter(url), referer, jobRuleId(job.jobId));
  }

  // The offscreen document closes itself once its queue drains, and after
  // createDocument() resolves its listener still isn't up for a moment. Both
  // look the same from here — no ack — so: (re)create and resend until acked.
  for (let attempt = 0; attempt < 100; attempt++) {
    await ensureOffscreen().catch(() => void 0); // e.g. the old document is still closing
    const ack = await send({ type: 'OFFSCREEN_START', job });
    if (ack?.ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  await removeRefererRule(jobRuleId(job.jobId));
  throw new Error('Could not start the download (offscreen document did not respond)');
}

/** Start a job, with the outcome in its record for any panel to see. */
export async function startJob(job: DownloadJob, detection: Detection): Promise<void> {
  await createJob(detection, job.jobId); // before the job can report anything
  try {
    await dispatch(job);
  } catch (e) {
    const { jobId, detectionId } = job;
    await recordProgress({ jobId, detectionId, phase: 'error', error: String(e) });
    throw e;
  }
  await markQueued(job.detectionId, job.jobId);
}

// --- Progress and end ---

/** Release what a job holds once `progress` has ended it. `onRecord` is the
 *  phase its record holds after that progress. */
async function release({ jobId, phase }: JobProgress, onRecord: Promise<JobPhase | undefined>): Promise<void> {
  // A finished job's files go when its download ends (downloadEnded). The first
  // end wins here too: a failure reported after the job's own "done" must not
  // delete an output Chrome is still copying.
  const files = onRecord.then((recorded) =>
    phase === 'done' || recorded === 'done' ? undefined : removeJobFiles(jobId),
  );
  await Promise.all([removeRefererRule(jobRuleId(jobId)), files]);
}

/** Record a job's progress, and release it if that was its end. Resolves once
 *  the record is written: the offscreen document closes on the reply, and a
 *  panel that finds no document must already see how the job ended. */
export async function jobProgress(progress: JobProgress): Promise<void> {
  const recorded = recordProgress(progress);
  await Promise.all([recorded, isTerminal(progress.phase) ? release(progress, recorded) : undefined]);
}

/** Fail the jobs left without an offscreen document: it died (out of memory),
 *  so nothing else will ever report their end. */
export async function checkJobs(): Promise<void> {
  // Read before looking for the document: a job that got one since would
  // otherwise be judged by its absence.
  const seen = await getJobs();
  if (await chrome.offscreen.hasDocument()) return;
  await Promise.all(
    seen.map(async (record) => {
      const failed = await failIfDead(record, 'The download stopped unexpectedly (possibly out of memory)');
      if (failed) await release(failed, Promise.resolve(failed.phase));
    }),
  );
}

// --- Saving a job's output ---
// The output is a file on disk (shared/jobFiles.ts). Chrome copies it into
// Downloads after download() returns, so the file has to stay until that
// download ends; the download id → job id link lives in storage.session.

export async function saveJobOutput(url: string, filename: string, jobId: string): Promise<number> {
  const id = await chrome.downloads.download({ url, filename, saveAs: false });
  await chrome.storage.session.set({ [savingKey(id)]: jobId });
  // A small file can be done before onChanged has the link to act on.
  const [item] = await chrome.downloads.search({ id });
  if (item?.state !== 'in_progress') await downloadEnded(id);
  return id;
}

export async function downloadEnded(downloadId: number): Promise<void> {
  const key = savingKey(downloadId);
  const jobId = (await chrome.storage.session.get(key))[key] as string | undefined;
  if (!jobId) return; // not one of ours, or already handled
  await chrome.storage.session.remove(key);
  await removeJobFiles(jobId);
}

// --- Startup ---

/** For a browser start, reload or update: no job survives one, and their files
 *  would otherwise stay forever. */
export function removeAllJobFiles(): Promise<void> {
  return removeJobFiles();
}
