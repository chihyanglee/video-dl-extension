import { afterEach, describe, it, expect, vi } from 'vitest';
import { fetchBytes } from './fetcher';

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
