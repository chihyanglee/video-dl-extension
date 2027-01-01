import { onMessage, type Reply } from '../shared/messages';
import { tabIdOfDetectionsKey } from '../shared/storage';
import { isListed, type Detection } from '../shared/types';
import { registerDetection } from './detect';
import { clearJobs, renameJob } from './jobs';
import { checkJobs, downloadEnded, jobProgress, removeAllJobFiles, saveJobOutput, startJob } from './lifecycle';
import { clearDetections, clearTab, patchDetection, removeDetection, resumeClears, undoClear } from './store';

// The service worker. Chrome kills it after ~30 s idle — even mid-download,
// since a long remux sends no messages — so it keeps NO job state in memory:
// everything here is either derived from the event at hand or lives in
// chrome.storage / the offscreen document.

registerDetection();

// --- Side panel: open on toolbar click ---
chrome.runtime.onInstalled.addListener(() => {
  void removeAllJobFiles(); // a reload or update ended every job
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.warn('sidePanel behavior:', e));
});

// No job survives a browser restart; their files would otherwise stay forever.
chrome.runtime.onStartup.addListener(() => void removeAllJobFiles());

// --- Tabs: detections belong to the page that produced them ---
chrome.tabs.onRemoved.addListener((tabId) => void clearTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) void clearTab(tabId); // new top-level navigation
});
// A "clear list" still in its undo window was being timed by the worker before this one.
void resumeClears();

// --- Badge: number of downloadable detections, straight from the store ---
void chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
void chrome.action.setBadgeTextColor({ color: '#1c1403' });
chrome.storage.session.onChanged.addListener((changes) => {
  for (const [key, change] of Object.entries(changes)) {
    const tabId = tabIdOfDetectionsKey(key);
    if (tabId === undefined) continue;
    const list = (change.newValue as Detection[] | undefined) ?? [];
    const n = list.filter((d) => d.supported && isListed(d)).length;
    chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => void 0); // tab already closed
  }
});

// --- Download jobs (lifecycle.ts) ---
chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state && state.current !== 'in_progress') void downloadEnded(id);
});

// --- Message routing ---
// Return undefined for messages another context owns (see onMessage).
const ok = (): Reply => ({ ok: true });

onMessage((msg) => {
  switch (msg.type) {
    case 'RENAME_DETECTION':
      return Promise.all([
        patchDetection(msg.tabId, msg.id, { customName: msg.name }),
        renameJob(msg.id, msg.name),
      ]).then(ok);

    case 'DISMISS_DETECTION':
      return removeDetection(msg.tabId, msg.id).then(ok);

    case 'CLEAR_DETECTIONS':
      return clearDetections(msg.tabId, msg.ids).then(ok);

    case 'UNDO_CLEAR':
      return undoClear(msg.tabId).then(ok);

    case 'START_DOWNLOAD':
      return startJob(msg.job, msg.detection).then(ok);

    case 'CLEAR_JOBS':
      return clearJobs(msg.detectionId).then(ok);

    case 'SAVE_JOB_OUTPUT':
      // A same-origin blob: URL of the job's file. Replying only once the
      // download has started keeps the sender (and so the blob URL) alive
      // until Chrome holds its own reference.
      return saveJobOutput(msg.url, msg.filename, msg.jobId).then((downloadId) => ({ ok: true, downloadId }));

    case 'JOB_PROGRESS':
      return jobProgress(msg.progress).then(ok);

    case 'CHECK_JOBS':
      return checkJobs().then(ok);

    default:
      return undefined;
  }
});
