import { withRefererRule } from '../shared/request';

// The side panel's own requests for a page's media. Each runs inside a Referer
// rule (shared/request.ts) so hotlink-protected CDNs answer; cookies ride on
// credentials:'include'.

export interface FetchBlobOptions {
  signal?: AbortSignal;
  /** Called as bytes arrive. `total` is 0 when the server didn't say. */
  onProgress?: (received: number, total: number) => void;
  /** Stop after about this many bytes (asked for with Range, and enforced). */
  maxBytes?: number;
}

// Received chunks are folded into a Blob this often, so a large download sits
// in Chrome's blob storage (which can page to disk), not in this page's heap.
const FLUSH_BYTES = 16 * 2 ** 20;

/** GET `url` into a Blob. */
export function fetchBlob(
  url: string,
  referer: string | undefined,
  { signal, onProgress, maxBytes = Infinity }: FetchBlobOptions = {},
): Promise<Blob> {
  return withRefererRule(url, referer, async () => {
    const res = await fetch(url, {
      credentials: 'include',
      signal,
      headers: Number.isFinite(maxBytes) ? { Range: `bytes=0-${maxBytes - 1}` } : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') ?? 'application/octet-stream';
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body) return res.blob(); // no stream available; can't track or cap

    const reader = res.body.getReader();
    const flushed: Blob[] = [];
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;
    let received = 0;
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(value);
      pendingBytes += value.length;
      received += value.length;
      if (pendingBytes >= FLUSH_BYTES) {
        flushed.push(new Blob(pending as BlobPart[]));
        pending = [];
        pendingBytes = 0;
      }
      onProgress?.(received, total);
    }
    // Stop the transfer if we quit early (the server ignored Range).
    void reader.cancel().catch(() => void 0);
    return new Blob([...flushed, ...pending] as BlobPart[], { type });
  });
}

export interface ProbeResult {
  status: number; // 0 when the request itself failed
  contentType: string;
  text?: string; // start of the body, when asked for
  error?: string;
}

/**
 * GET `url` and report its status + content-type (spots a 403 or an expired
 * token). With `textBytes`, also returns that much of the body as text. The
 * rest of the body is never downloaded — it may be a whole video file.
 */
export async function probe(url: string, referer?: string, textBytes = 0): Promise<ProbeResult> {
  try {
    return await withRefererRule(url, referer, async () => {
      const res = await fetch(url, { credentials: 'include' });
      const result: ProbeResult = { status: res.status, contentType: res.headers.get('content-type') ?? '' };
      const reader = res.body?.getReader();
      if (reader && textBytes > 0) {
        const decoder = new TextDecoder();
        let text = '';
        while (text.length < textBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        result.text = text.slice(0, textBytes);
      }
      void reader?.cancel().catch(() => void 0);
      return result;
    });
  } catch (e) {
    return { status: 0, contentType: '', error: String(e) };
  }
}
