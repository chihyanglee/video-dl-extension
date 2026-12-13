import { detectionsKey } from '../shared/storage';
import type { Detection } from '../shared/types';

// Per-tab detection lists in chrome.storage.session: they survive service-worker
// restarts and die with the browser session. This module is the only writer,
// and every write goes through `mutateDetections`. Readers (the side panel, the
// toolbar badge) watch storage.onChanged for the key — a write is the change
// notification, so no caller has to remember to announce it.

export async function getDetections(tabId: number): Promise<Detection[]> {
  const key = detectionsKey(tabId);
  const res = await chrome.storage.session.get(key);
  return (res[key] as Detection[] | undefined) ?? [];
}

const chains = new Map<number, Promise<unknown>>();

/**
 * Atomically read this tab's detections, transform them, and write back.
 * `mutate` runs with the freshly-read list and returns the next list, or null
 * for "no change". Resolves true if a write happened. Serializes per tab so
 * concurrent read-modify-writes (e.g. X demuxed renditions) can't clobber.
 *
 * Decide inside `mutate`, not before calling: anything read earlier may be
 * stale by the time this runs.
 */
export function mutateDetections(
  tabId: number,
  mutate: (list: Detection[]) => Detection[] | null,
): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    const next = mutate(await getDetections(tabId));
    if (!next) return false;
    const key = detectionsKey(tabId);
    if (next.length) await chrome.storage.session.set({ [key]: next });
    else await chrome.storage.session.remove(key);
    return true;
  };
  const result = (chains.get(tabId) ?? Promise.resolve()).then(run, run);
  chains.set(tabId, result.catch(() => undefined));
  return result;
}

export function patchDetection(
  tabId: number,
  id: string,
  patch: Partial<Detection>,
): Promise<boolean> {
  return mutateDetections(tabId, (list) =>
    list.some((d) => d.id === id) ? list.map((d) => (d.id === id ? { ...d, ...patch } : d)) : null,
  );
}

export function removeDetection(tabId: number, id: string): Promise<boolean> {
  return mutateDetections(tabId, (list) =>
    list.some((d) => d.id === id) ? list.filter((d) => d.id !== id) : null,
  );
}

export function clearTab(tabId: number): Promise<boolean> {
  return mutateDetections(tabId, (list) => (list.length ? [] : null));
}
