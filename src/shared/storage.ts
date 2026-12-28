// chrome.storage keys that more than one context touches.

/**
 * storage.session — one tab's `Detection[]`. Only the service worker writes it
 * (background/store.ts). The side panel and the toolbar badge read it and watch
 * `storage.onChanged`, so a write is also the change notification.
 */
export const detectionsKey = (tabId: number): string => `detections:${tabId}`;

/** Inverse of `detectionsKey`; undefined for any other key. */
export function tabIdOfDetectionsKey(key: string): number | undefined {
  const m = /^detections:(\d+)$/.exec(key);
  return m ? Number(m[1]) : undefined;
}

/**
 * storage.session — one HLS/DASH download's `JobRecord`. Only the service worker
 * writes it (background/jobs.ts); the side panel reads and watches it.
 */
export const jobKey = (detectionId: string): string => `job:${detectionId}`;

/** Inverse of `jobKey`; undefined for any other key. */
export const detectionIdOfJobKey = (key: string): string | undefined =>
  key.startsWith('job:') ? key.slice('job:'.length) : undefined;

/**
 * storage.session — the job id whose output (shared/jobFiles.ts) Chrome is
 * copying into Downloads as this download; the service worker deletes the
 * job's files when the download ends.
 */
export const savingKey = (downloadId: number): string => `saving:${downloadId}`;

/** storage.local — boolean. The side panel's pause button writes it; the
 *  detector (background/detect.ts) reads it. */
export const PAUSE_KEY = 'detectPaused';
