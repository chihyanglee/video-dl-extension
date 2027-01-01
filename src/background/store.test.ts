import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import type { Detection } from '../shared/types';
import { installFakeBrowser } from '../testing/fakeBrowser';
import {
  UNDO_MS,
  clearDetections,
  clearTab,
  getDetections,
  mutateDetections,
  patchDetection,
  removeDetection,
  resumeClears,
  undoClear,
} from './store';

let data: Record<string, unknown>;

beforeEach(() => {
  data = installFakeBrowser().session;
});

const det = (id: string, tabId: number): Detection => ({
  id, tabId, manifestUrl: `u${id}`, pageUrl: '', pageTitle: '', kind: 'media',
  variants: [], encryption: 'none', live: false, supported: true, headers: {}, detectedAt: 0,
});

describe('mutateDetections', () => {
  it('does not lose concurrent appends to the same tab', async () => {
    const tabId = 1;
    const N = 25;
    await Promise.all(
      Array.from({ length: N }, (_n, i) =>
        mutateDetections(tabId, (list) => [...list, det(String(i), tabId)]),
      ),
    );
    const list = await getDetections(tabId);
    expect(list).toHaveLength(N);
    expect(new Set(list.map((d) => d.id)).size).toBe(N);
  });

  it('writes nothing and resolves false when mutate returns null', async () => {
    expect(await mutateDetections(2, () => null)).toBe(false);
    expect(data).toEqual({});
  });

  it('keeps serving the tab after a mutate throws', async () => {
    await expect(mutateDetections(3, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await mutateDetections(3, (list) => [...list, det('a', 3)])).toBe(true);
    expect(await getDetections(3)).toHaveLength(1);
  });
});

describe('patchDetection / removeDetection / clearTab', () => {
  beforeEach(() => mutateDetections(4, () => [det('a', 4), det('b', 4)]));

  it('patches only the matching detection', async () => {
    expect(await patchDetection(4, 'a', { customName: 'renamed' })).toBe(true);
    const list = await getDetections(4);
    expect(list.map((d) => d.customName)).toEqual(['renamed', undefined]);
  });

  it('reports no change for an unknown id', async () => {
    expect(await patchDetection(4, 'zz', { customName: 'x' })).toBe(false);
    expect(await removeDetection(4, 'zz')).toBe(false);
  });

  it('removes one detection, and drops the storage key with the last one', async () => {
    await removeDetection(4, 'a');
    expect((await getDetections(4)).map((d) => d.id)).toEqual(['b']);
    await removeDetection(4, 'b');
    expect(data).toEqual({});
  });

  it('clears a tab once', async () => {
    expect(await clearTab(4)).toBe(true);
    expect(await clearTab(4)).toBe(false);
    expect(data).toEqual({});
  });
});

describe('clear list', () => {
  const TAB = 5;
  /** Each row's clearedAt, once every write queued for the tab has been made. */
  const cleared = async () => {
    await mutateDetections(TAB, () => null);
    return Object.fromEntries((await getDetections(TAB)).map((d) => [d.id, d.clearedAt]));
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    await mutateDetections(TAB, () => [det('a', TAB), det('b', TAB), det('c', TAB)]);
  });
  afterEach(() => vi.useRealTimers());

  it('marks the cleared rows, and leaves the others', async () => {
    await clearDetections(TAB, ['a', 'b']);
    expect(await cleared()).toEqual({ a: 1_000, b: 1_000, c: undefined });
  });

  it('changes nothing for rows the tab no longer has', async () => {
    await clearDetections(TAB, ['zz']);
    expect(await cleared()).toEqual({ a: undefined, b: undefined, c: undefined });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes them when the undo window closes, and not before', async () => {
    await clearDetections(TAB, ['a', 'b']);
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
    expect(Object.keys(await cleared())).toEqual(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await cleared()).toEqual({ c: undefined });
  });

  it('removes them in one write', async () => {
    await clearDetections(TAB, ['a', 'b', 'c']);
    const writes: unknown[] = [];
    chrome.storage.session.onChanged.addListener((changes) => writes.push(changes));
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await cleared();
    expect(writes).toHaveLength(1);
    expect(data).toEqual({});
  });

  it('brings them back on undo, for good', async () => {
    await clearDetections(TAB, ['a', 'b']);
    await undoClear(TAB);
    expect(await cleared()).toEqual({ a: undefined, b: undefined, c: undefined });
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(Object.keys(await cleared())).toEqual(['a', 'b', 'c']);
  });

  it('gives rows cleared again after an undo a whole window of their own', async () => {
    await clearDetections(TAB, ['a']);
    await vi.advanceTimersByTimeAsync(2_000);
    await undoClear(TAB);
    await clearDetections(TAB, ['a']);
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1); // the first clear's time is long up
    expect(await cleared()).toEqual({ a: 3_000, b: undefined, c: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(Object.keys(await cleared())).toEqual(['b', 'c']);
  });

  it("ends an earlier clear's window with the next clear", async () => {
    await clearDetections(TAB, ['a']);
    await vi.advanceTimersByTimeAsync(1_000);
    await clearDetections(TAB, ['b']);
    expect(await cleared()).toEqual({ b: 2_000, c: undefined });
    await undoClear(TAB);
    expect(await cleared()).toEqual({ b: undefined, c: undefined });
  });

  // The wait is a timer, which a stopped service worker loses: all it leaves is the mark.
  const leftWaiting = (id: string, clearedAt: number) =>
    mutateDetections(TAB, (list) => list.map((d) => (d.id === id ? { ...d, clearedAt } : d)));

  it('is finished by a service worker started after the window closed', async () => {
    await leftWaiting('a', 1_000);
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(await cleared()).toEqual({ a: 1_000, b: undefined, c: undefined });
    await resumeClears();
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(await cleared())).toEqual(['b', 'c']);
  });

  it('is waited out by a service worker started inside the window', async () => {
    await leftWaiting('a', 1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await resumeClears();
    await vi.advanceTimersByTimeAsync(UNDO_MS - 2_000 - 1);
    expect(Object.keys(await cleared())).toEqual(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(1);
    expect(Object.keys(await cleared())).toEqual(['b', 'c']);
  });
});
