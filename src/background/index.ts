import { hashId } from '../shared/hash';
import { removeJobFiles } from '../shared/jobFiles';
import { onMessage, send, type Reply } from '../shared/messages';
import { addRefererRule, hostFilter, removeRefererRule } from '../shared/request';
import { savingKey, tabIdOfDetectionsKey } from '../shared/storage';
import { isTerminal, type Detection, type DownloadJob } from '../shared/types';
import { registerDetection } from './detect';
import { clearJobs, createJob, isSaved, markQueued, recordProgress, renameJob } from './jobs';
import { clearTab, patchDetection, removeDetection } from './store';

// The service worker. Chrome kills it after ~30 s idle — even mid-download,
// since a long remux sends no messages — so it keeps NO job state in memory:
// everything here is either derived from the event at hand or lives in
// chrome.storage / the offscreen document.

registerDetection();

// --- Side panel: open on toolbar click ---
chrome.runtime.onInstalled.addListener(() => {
  void removeJobFiles(); // a reload or update ended every job
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.warn('sidePanel behavior:', e));
});

// No job survives a browser restart; their files would otherwise stay forever.
chrome.runtime.onStartup.addListener(() => void removeJobFiles());

// --- Tabs: detections belong to the page that produced them ---
chrome.tabs.onRemoved.addListener((tabId) => void clearTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) void clearTab(tabId); // new top-level navigation
});

// --- Badge: number of downloadable detections, straight from the store ---
void chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
void chrome.action.setBadgeTextColor({ color: '#1c1403' });
chrome.storage.session.onChanged.addListener((changes) => {
  for (const [key, change] of Object.entries(changes)) {
    const tabId = tabIdOfDetectionsKey(key);
    if (tabId === undefined) continue;
    const list = (change.newValue as Detection[] | undefined) ?? [];
    const n = list.filter((d) => d.supported).length;
    chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => void 0); // tab already closed
  }
});

// --- Download jobs ---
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

async function startJob(job: DownloadJob): Promise<void> {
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

/** `startJob`, with its outcome in the job's record for any panel to see. */
async function startRecordedJob(job: DownloadJob, detection: Detection): Promise<void> {
  await createJob(detection, job.jobId); // before the job can report anything
  try {
    await startJob(job);
  } catch (e) {
    const { jobId, detectionId } = job;
    await recordProgress({ jobId, detectionId, phase: 'error', error: String(e) });
    throw e;
  }
  await markQueued(job.detectionId, job.jobId);
}

// --- Saving a job's output ---
// The output is a file on disk (shared/jobFiles.ts). Chrome copies it into
// Downloads after download() returns, so the file has to stay until that
// download ends; the download id → job id link lives in storage.session.

async function saveJobOutput(url: string, filename: string, jobId: string): Promise<number> {
  const id = await chrome.downloads.download({ url, filename, saveAs: false });
  await chrome.storage.session.set({ [savingKey(id)]: jobId });
  // A small file can be done before onChanged has the link to act on.
  const [item] = await chrome.downloads.search({ id });
  if (item?.state !== 'in_progress') await savingEnded(id);
  return id;
}

async function savingEnded(downloadId: number): Promise<void> {
  const key = savingKey(downloadId);
  const jobId = (await chrome.storage.session.get(key))[key] as string | undefined;
  if (!jobId) return; // not one of ours, or already handled
  await chrome.storage.session.remove(key);
  await removeJobFiles(jobId);
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state && state.current !== 'in_progress') void savingEnded(id);
});

// --- Message routing ---
// Return undefined for messages another context owns (see onMessage).
const ok = (): Reply => ({ ok: true });

onMessage((msg) => {
  switch (msg.type) {
    case 'CLEAR_DETECTIONS':
      return clearTab(msg.tabId).then(ok);

    case 'RENAME_DETECTION':
      return Promise.all([
        patchDetection(msg.tabId, msg.id, { customName: msg.name }),
        renameJob(msg.id, msg.name),
      ]).then(ok);

    case 'DISMISS_DETECTION':
      return removeDetection(msg.tabId, msg.id).then(ok);

    case 'START_DOWNLOAD':
      return startRecordedJob(msg.job, msg.detection).then(ok);

    case 'CLEAR_JOBS':
      return clearJobs(msg.detectionId).then(ok);

    case 'SAVE_JOB_OUTPUT':
      // A same-origin blob: URL of the job's file. Replying only once the
      // download has started keeps the sender (and so the blob URL) alive
      // until Chrome holds its own reference.
      return saveJobOutput(msg.url, msg.filename, msg.jobId).then((downloadId) => ({ ok: true, downloadId }));

    case 'JOB_PROGRESS': {
      const { phase, jobId, detectionId } = msg.progress;
      const recorded = recordProgress(msg.progress);
      if (!isTerminal(phase)) return recorded.then(ok);
      // A finished job's files go when its download ends (savingEnded). The
      // first end wins here too: a failure reported after the job's own "done"
      // (the panel's watchdog can lose that race) must not delete an output
      // Chrome is still copying.
      const files = recorded
        .then(() => phase === 'done' || isSaved(detectionId, jobId))
        .then((saved) => (saved ? undefined : removeJobFiles(jobId)));
      // The reply waits for the record: the offscreen document closes on it, and
      // a panel that finds no document must already see how the job ended.
      return Promise.all([recorded, removeRefererRule(jobRuleId(jobId)), files]).then(ok);
    }

    default:
      return undefined;
  }
});
