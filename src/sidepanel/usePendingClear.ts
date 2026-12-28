import { useCallback, useEffect, useRef, useState } from 'react';
import { send } from '../shared/messages';
import type { Detection, StreamId } from '../shared/types';

const UNDO_MS = 5_000;

interface Pending {
  tabId: number;
  clearedAt: number;
  /** id → detectedAt, so a stream detected again is not mistaken for the cleared one. */
  items: Map<StreamId, number>;
}

/**
 * "Clear list" with undo. Dismissed videos that already loaded are never
 * detected again, so rows are only hidden at first, and dismissed for real
 * once the undo window closes.
 */
export function usePendingClear(tabId: number | null, detections: Detection[]) {
  const [pending, setPending] = useState<Pending | null>(null);
  // Commit runs from timers and cleanups, which must not see a stale value.
  const ref = useRef<Pending | null>(null);
  const set = useCallback((next: Pending | null) => {
    ref.current = next;
    setPending(next);
  }, []);

  const commit = useCallback(() => {
    const p = ref.current;
    if (!p) return;
    set(null);
    for (const id of p.items.keys()) void send({ type: 'DISMISS_DETECTION', tabId: p.tabId, id });
  }, [set]);

  // Tab switch or unmount. Closing the side panel unmounts nothing, hence pagehide.
  useEffect(() => {
    window.addEventListener('pagehide', commit);
    return () => {
      window.removeEventListener('pagehide', commit);
      commit();
    };
  }, [tabId, commit]);

  const clearedAt = pending?.clearedAt;
  useEffect(() => {
    if (clearedAt === undefined) return;
    const timer = setTimeout(commit, UNDO_MS);
    return () => clearTimeout(timer);
    // Keyed on the click, not on `pending`: pruning must not restart the wait.
  }, [clearedAt, commit]);

  // A navigation empties the list; forget those ids, or the commit would
  // dismiss the same streams as detected afresh on the reloaded page.
  useEffect(() => {
    const p = ref.current;
    if (!p || p.tabId !== tabId) return;
    const now = new Map(detections.map((d) => [d.id, d.detectedAt]));
    const kept = [...p.items].filter(([id, at]) => now.get(id) === at);
    if (kept.length === p.items.size) return;
    set(kept.length ? { ...p, items: new Map(kept) } : null);
  }, [detections, tabId, set]);

  const clearRows = useCallback(
    (rows: Detection[]) => {
      commit(); // an earlier clear's undo window ends here
      if (tabId != null && rows.length) {
        set({ tabId, clearedAt: Date.now(), items: new Map(rows.map((d) => [d.id, d.detectedAt])) });
      }
    },
    [tabId, commit, set],
  );

  const undo = useCallback(() => set(null), [set]);

  const current = pending && pending.tabId === tabId ? pending : null;
  const isHidden = (d: Detection): boolean => current?.items.get(d.id) === d.detectedAt;

  return { isHidden, hiddenCount: current?.items.size ?? 0, clearRows, undo };
}
