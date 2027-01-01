import { detectionsKey, tabIdOfDetectionsKey } from '../shared/storage';
import { isListed, type Detection } from '../shared/types';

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

// --- "Clear list", with undo ---
// Cleared rows are marked (`clearedAt`) and stay stored until the undo window
// closes; the panel and the badge leave marked rows out. The panel only asks:
// the wait is the worker's, because a closing panel can't be relied on to say
// anything. The mark is what is timed, not a timer alone: a worker stopped
// inside the window picks the wait up again when it next starts (resumeClears).

/** How long a "clear list" can be undone. */
export const UNDO_MS = 5_000;

/** Remove the rows cleared at `clearedAt`, all in one write, once their window has closed. */
function removeWhenDue(tabId: number, clearedAt: number): void {
  const remove = (): Promise<boolean> =>
    mutateDetections(tabId, (list) => {
      const kept = list.filter((d) => d.clearedAt !== clearedAt);
      return kept.length === list.length ? null : kept; // undone, or the tab moved on
    });
  setTimeout(() => void remove(), Math.max(0, clearedAt + UNDO_MS - Date.now()));
}

export async function clearDetections(tabId: number, ids: string[]): Promise<void> {
  const cleared = new Set(ids);
  const clearedAt = Date.now();
  const changed = await mutateDetections(tabId, (list) => {
    if (!list.some((d) => cleared.has(d.id) && isListed(d))) return null;
    // One undo, for the latest clear: the rows of an earlier one go now.
    return list.filter(isListed).map((d) => (cleared.has(d.id) ? { ...d, clearedAt } : d));
  });
  if (changed) removeWhenDue(tabId, clearedAt);
}

export function undoClear(tabId: number): Promise<boolean> {
  return mutateDetections(tabId, (list) =>
    list.every(isListed) ? null : list.map(({ clearedAt: _, ...d }) => d),
  );
}

/** At service-worker start: wait out the clears a stopped worker left waiting. */
export async function resumeClears(): Promise<void> {
  for (const [key, list] of Object.entries(await chrome.storage.session.get(null))) {
    const tabId = tabIdOfDetectionsKey(key);
    if (tabId === undefined) continue;
    const times = (list as Detection[]).flatMap((d) => d.clearedAt ?? []);
    for (const clearedAt of new Set(times)) removeWhenDue(tabId, clearedAt);
  }
}
