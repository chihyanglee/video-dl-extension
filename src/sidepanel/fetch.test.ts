import { describe, it, expect, afterEach, vi } from 'vitest';
import { fetchBlob, probe } from './fetch';

// No referer is passed, so no declarativeNetRequest rule (and no chrome mock) is needed.

/** A response body of `chunks` chunks of `size` bytes; counts how many were pulled. */
function body(chunks: number, size: number) {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled === chunks) return controller.close();
        controller.enqueue(new Uint8Array(size).fill(pulled++));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled: () => pulled, cancelled: () => cancelled };
}

function mockFetch(stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(stream, { headers }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchBlob', () => {
  it('returns the whole body in order, across flushes, and reports progress', async () => {
    const MB = 2 ** 20;
    const b = body(40, MB); // 40 MiB → more than two 16 MiB flushes
    mockFetch(b.stream, { 'content-length': String(40 * MB), 'content-type': 'video/mp4' });
    const seen: number[] = [];
    const blob = await fetchBlob('https://h/v.mp4', undefined, { onProgress: (r, t) => seen.push(r / t) });
    expect(blob.size).toBe(40 * MB);
    expect(blob.type).toBe('video/mp4');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    for (let i = 0; i < 40; i++) expect(bytes[i * MB]).toBe(i);
    expect(seen).toHaveLength(40);
    expect(seen.at(-1)).toBe(1);
  });

  it('asks for and enforces maxBytes even when the server ignores Range', async () => {
    const b = body(100, 1000);
    const fetchMock = mockFetch(b.stream);
    const blob = await fetchBlob('https://h/v.mp4', undefined, { maxBytes: 2500 });
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Range).toBe('bytes=0-2499');
    expect(blob.size).toBe(3000); // stops at the first chunk boundary past the cap
    expect(b.cancelled()).toBe(true);
    expect(b.pulled()).toBeLessThan(10);
  });

  it('rejects on an HTTP error', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 403 }));
    await expect(fetchBlob('https://h/v.mp4', undefined)).rejects.toThrow('HTTP 403');
  });
});

describe('probe', () => {
  it('reports status and content-type without reading the body', async () => {
    const b = body(100, 1000);
    mockFetch(b.stream, { 'content-type': 'video/mp4' });
    expect(await probe('https://h/v.mp4')).toEqual({ status: 200, contentType: 'video/mp4' });
    expect(b.cancelled()).toBe(true);
    expect(b.pulled()).toBeLessThan(3);
  });

  it('returns only the first textBytes of the body', async () => {
    const text = '#EXTM3U\n'.repeat(1000);
    vi.stubGlobal('fetch', async () => new Response(text));
    const r = await probe('https://h/a.m3u8', undefined, 20);
    expect(r.text).toBe(text.slice(0, 20));
  });

  it('turns a network failure into status 0', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await probe('https://h/x')).toEqual({ status: 0, contentType: '', error: 'TypeError: Failed to fetch' });
  });
});
