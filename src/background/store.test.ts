import { describe, it, expect, beforeEach } from 'vitest';
import type { Detection } from '../shared/types';
import { clearTab, getDetections, mutateDetections, patchDetection, removeDetection } from './store';

let data: Record<string, unknown>;

beforeEach(() => {
  data = {};
  (globalThis as any).chrome = {
    storage: { session: {
      get: async (k: string) => ({ [k]: data[k] }),
      set: async (obj: Record<string, unknown>) => { Object.assign(data, obj); },
      remove: async (k: string) => { delete data[k]; },
    } },
  };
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
