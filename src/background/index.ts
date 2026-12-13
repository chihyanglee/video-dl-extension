import { hashId } from '../shared/hash';
import { onMessage, send, type Reply } from '../shared/messages';
import { addRefererRule, hostFilter, removeRefererRule } from '../shared/request';
import { tabIdOfDetectionsKey } from '../shared/storage';
import { isTerminal, type Detection, type DownloadJob } from '../shared/types';
import { registerDetection } from './detect';
import { clearTab, patchDetection, removeDetection } from './store';

// The service worker. Chrome kills it after ~30 s idle — even mid-download,
// since a long remux sends no messages — so it keeps NO job state in memory:
// everything here is either derived from the event at hand or lives in
// chrome.storage / the offscreen document.

registerDetection();

// --- Side panel: open on toolbar click ---
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.warn('sidePanel behavior:', e));
});

// --- Tabs: detections belong to the page that produced them ---
chrome.tabs.onRemoved.addListener((tabId) => void clearTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) void clearTab(tabId); // new top-level navigation
});

// --- Badge: number of downloadable detections, straight from the store ---
void chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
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
      justification: 'Fetch HLS/DASH segments and remux them to MP4 with ffmpeg.wasm.',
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
  // manifest's host, until the job's terminal JOB_PROGRESS.
  const manifestUrl =
    job.source.type === 'hls' ? job.source.mediaPlaylistUrl : job.source.mpdUrl;
  const { referer } = job.headers;
  if (referer) {
    await addRefererRule(hostFilter(manifestUrl), referer, jobRuleId(job.jobId));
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

// --- Message routing ---
// Return undefined for messages another context owns (see onMessage).
const ok = (): Reply => ({ ok: true });

onMessage((msg) => {
  switch (msg.type) {
    case 'CLEAR_DETECTIONS':
      return clearTab(msg.tabId).then(ok);

    case 'RENAME_DETECTION':
      return patchDetection(msg.tabId, msg.id, { customName: msg.name }).then(ok);

    case 'DISMISS_DETECTION':
      return removeDetection(msg.tabId, msg.id).then(ok);

    case 'START_DOWNLOAD':
      return startJob(msg.job).then(ok);

    case 'OFFSCREEN_SAVE':
      // Offscreen documents have no chrome.downloads; it hands us a same-origin
      // blob: URL. Replying only once the download has started keeps the
      // document (and so the blob) alive until Chrome holds its own reference.
      return chrome.downloads
        .download({ url: msg.url, filename: msg.filename, saveAs: false })
        .then(ok);

    case 'JOB_PROGRESS':
      // The side panel shows progress; here only the end of a job matters.
      if (!isTerminal(msg.progress.phase)) return undefined;
      return removeRefererRule(jobRuleId(msg.progress.jobId)).then(ok);

    default:
      return undefined;
  }
});
