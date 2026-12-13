import { afterEach, describe, it, expect, vi } from 'vitest';
import { fetchBytes, mapPool } from './fetcher';

const tick = () => new Promise<void>((r) => setTimeout(r, 1));

describe('mapPool', () => {
  it('keeps input order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapPool([5, 1, 4, 2, 3, 0, 6], 3, async (n, i) => {
      peak = Math.max(peak, ++inFlight);
      for (let k = 0; k < n; k++) await tick(); // later items can finish first
      inFlight--;
      return `${i}:${n}`;
    });
    expect(out).toEqual(['0:5', '1:1', '2:4', '3:2', '4:3', '5:0', '6:6']);
    expect(peak).toBe(3);
  });

  it('rejects with the first error and starts nothing new after it', async () => {
    const started: number[] = [];
    await expect(
      mapPool([0, 1, 2, 3, 4, 5], 2, async (n) => {
        started.push(n);
        await tick();
        if (n === 1) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    await tick();
    await tick();
    expect(started.length).toBeLessThan(6);
  });

  it('handles an empty list', async () => {
    expect(await mapPool([], 4, async () => 1)).toEqual([]);
  });
});

describe('fetchBytes with a byte range', () => {
  afterEach(() => vi.unstubAllGlobals());

  const file = Uint8Array.from({ length: 100 }, (_v, i) => i);
  const ref = { url: 'https://h/all.m4s', byteRange: { offset: 10, length: 5 } };
  const signal = new AbortController().signal;

  it('asks for the range and takes a 206 body as it is', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(file.slice(10, 15), { status: 206 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bytes = await fetchBytes(ref, {}, signal);
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Range).toBe('bytes=10-14');
    expect([...bytes]).toEqual([10, 11, 12, 13, 14]);
  });

  it('cuts the range out when the server ignores Range and sends the whole file', async () => {
    vi.stubGlobal('fetch', async () => new Response(file, { status: 200 }));
    expect([...(await fetchBytes(ref, {}, signal))]).toEqual([10, 11, 12, 13, 14]);
  });
});
