// Row text: durations, sizes, job status and error messages. Pure, so it can be tested.
import type { Detection, DetectionKind, JobProgress, Variant } from '../shared/types';

export function variantLabel(v: Variant): string {
  if (v.height) return `${v.height}p`;
  if (v.resolution) return v.resolution;
  if (v.bandwidth) return `${Math.round(v.bandwidth / 1000)} kbps`;
  return 'default';
}

/** "1:05" or "2:05:07"; empty when unknown. */
export function formatDuration(sec?: number): string {
  // Round once, up front, so the seconds field can never read ":60".
  const total = Math.round(sec ?? 0);
  if (!total) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function formatBytes(bytes: number): string {
  const mb = bytes / 1e6;
  // Compare what would be printed, or 999.7 MB shows as "1000 MB".
  if (Math.round(mb) >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
  return `${mb.toFixed(mb < 99.95 ? 1 : 0)} MB`;
}

/** A variant's size estimated from its bitrate; empty when it can't be. */
export function formatEstimate(det: Pick<Detection, 'durationSec'>, v: Variant): string {
  if (!det.durationSec || !v.bandwidth) return '';
  return `~${formatBytes((det.durationSec * v.bandwidth) / 8)}`;
}

/** A direct file with no Content-Length: bytes received are the only measure. */
function isUnsized(p: JobProgress, kind: DetectionKind): boolean {
  return kind === 'file' && !p.percent && p.received !== undefined;
}

/** True when there is no fraction to draw. */
export function isIndeterminate(p: JobProgress, kind: DetectionKind): boolean {
  return p.percent === undefined || isUnsized(p, kind);
}

/** What the job is doing, without the percent. */
export function phaseText(p: JobProgress, kind: DetectionKind): string {
  switch (p.phase) {
    case 'preparing':
      return 'Starting…';
    case 'queued':
      return 'Waiting for other downloads…';
    case 'manifest':
      return 'Reading playlist…';
    case 'key':
      return 'Fetching key…';
    case 'segments':
      return p.total ? `Downloading ${p.fetched ?? 0}/${p.total}` : 'Downloading';
    case 'remux':
      return 'Converting to MP4…';
    case 'saving':
      // For a direct file, 'saving' is the whole download.
      if (kind !== 'file') return 'Saving…';
      return isUnsized(p, kind) ? `Downloading ${formatBytes(p.received ?? 0)}` : 'Downloading';
    case 'done':
      return 'Saved';
    case 'error':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

/** The whole status as one sentence (what a screen reader hears for the bar). */
export function statusText(p: JobProgress, kind: DetectionKind, quality?: string): string {
  const parts = [phaseText(p, kind)];
  if (!isIndeterminate(p, kind)) parts.push(`${p.percent}%`);
  if (quality) parts.push(quality);
  return parts.join(' · ');
}

/** A job's raw error as something a person can act on. */
export function friendlyError(raw = ''): string {
  const text = raw.replace(/^Error: /, '');
  // Matched anywhere: the fetcher wraps it ("Failed after 5 attempts: Error: HTTP 404 for …").
  const status = /\bHTTP (\d{3})\b/.exec(text)?.[1];
  if (status === '401' || status === '403') {
    return `The server refused the request (HTTP ${status}). Reload the page and try again.`;
  }
  if (status === '404' || status === '410') return `The video is no longer at this address (HTTP ${status}).`;
  if (status === '429') return 'Too many requests (HTTP 429). Wait a moment and retry.';
  if (status?.startsWith('5')) return `The server had a problem (HTTP ${status}). Try again later.`;
  if (/failed to fetch|network ?error|\bnetwork\b/i.test(text)) return 'Network error. Check your connection and retry.';
  return text || 'The download failed.';
}
