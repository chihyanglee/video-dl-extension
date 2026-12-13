import type { SegmentRef } from '../shared/m3u8';
import { authHeaders } from '../shared/request';
import type { CapturedHeaders } from '../shared/types';

const MAX_RETRIES = 3;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * GET a segment / key / manifest with retries (3 attempts, 250 ms × 2ⁿ
 * backoff). Cookies ride on credentials:'include'; the page's Referer is forced
 * by the job's declarativeNetRequest rule, owned by the service worker.
 */
export async function fetchBytes(
  { url, byteRange }: SegmentRef,
  headers: CapturedHeaders,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const requestHeaders = authHeaders(headers);
  // CMAF single-file segments: request just this sub-range of the .m4s.
  if (byteRange) {
    requestHeaders['Range'] = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, { headers: requestHeaders, credentials: 'include', signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      // A Range request should yield 206. A server that ignores Range answers
      // 200 with the whole file: cut our part out of it.
      return byteRange && res.status === 200
        ? bytes.subarray(byteRange.offset, byteRange.offset + byteRange.length)
        : bytes;
    } catch (e) {
      if (signal.aborted) throw e;
      lastErr = e;
      await sleep(250 * 2 ** attempt);
    }
  }
  throw new Error(`Failed after ${MAX_RETRIES} attempts: ${String(lastErr)}`);
}

/**
 * `items.map(fn)` with at most `limit` calls in flight; results keep the input
 * order. Rejects with the first error, and starts no new call after it.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
