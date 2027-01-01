// What a download will be called and what its job fetches. The row and the job
// both ask here, so the row shows exactly what gets saved. Pure, so it can be tested.
import { fileExt } from '../shared/file';
import { refererFor } from '../shared/request';
import type { Detection, DownloadJob, JobSource, StreamId, Variant } from '../shared/types';

/** A name made safe for a file; may be empty. */
export function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** The file name without its extension. */
export function baseName(det: Pick<Detection, 'customName' | 'pageTitle' | 'manifestUrl'>): string {
  return sanitizeName(det.customName || det.pageTitle) || sanitizeName(hostname(det.manifestUrl)) || 'video';
}

// --- A name typed into a row ---
// The store has a rename only after a round trip through the service worker.
// What is typed counts at once: a download started in between is saved under
// it, and a row drawn again in between (it moves to Downloads when its job
// starts) does not come up under the old name.

/** The detection under the name typed into its row; itself if that is no change. */
export function named(det: Detection, typed: string): Detection {
  const current = baseName(det);
  // Untouched: not re-sanitised, as a name cut at the length limit may end in a space.
  if (typed === current) return det;
  const clean = sanitizeName(typed);
  return clean && clean !== current ? { ...det, customName: clean } : det;
}

/** The stored list under the names typed in this panel (by detection id). */
export function withTypedNames(stored: Detection[], typed: Record<StreamId, string>): Detection[] {
  if (!stored.some((d) => typed[d.id] !== undefined)) return stored;
  return stored.map((d) => (typed[d.id] === undefined ? d : { ...d, customName: typed[d.id] }));
}

/** The typed names the store doesn't show yet. A row it no longer lists is done with too. */
export function namesInFlight(stored: Detection[], typed: Record<StreamId, string>): Record<StreamId, string> {
  const waiting = Object.entries(typed).filter(([id, name]) =>
    stored.some((d) => d.id === id && d.customName !== name),
  );
  return waiting.length === Object.keys(typed).length ? typed : Object.fromEntries(waiting);
}

/** What tells one of a detection's variants from the others. Its place in the
 *  list does not: the list is re-sorted as renditions are detected. (DASH
 *  representations share the manifest's URL; a playlist can be listed once per
 *  audio track.) */
export const variantKey = (v: Variant): string => `${v.repId ?? ''} ${v.url} ${v.audioUrl ?? ''}`;

/** The variant a remembered `variantKey` means, if the detection still has it. */
export function pickedVariant(variants: Variant[], key: string | undefined): Variant | undefined {
  return key === undefined ? undefined : variants.find((v) => variantKey(v) === key);
}

/** The saved file's extension: a direct file keeps its own; HLS/DASH are remuxed to mp4. */
export function outExtension(det: Pick<Detection, 'kind' | 'manifestUrl'>): string {
  return (det.kind === 'file' && fileExt(det.manifestUrl)) || 'mp4';
}

/** The job the panel sends to download a detection. */
export function planJob(det: Detection, variant: Variant | undefined, jobId: string): DownloadJob {
  let source: JobSource;
  // A job has no page URL, so the Referer it falls back to is settled here.
  const headers = { ...det.headers, referer: refererFor(det) };
  if (det.kind === 'file') {
    source = { type: 'file', url: det.manifestUrl };
  } else if (det.kind === 'dash') {
    source = { type: 'dash', mpdUrl: det.manifestUrl, videoRepId: variant?.repId ?? '' };
  } else {
    source = {
      type: 'hls',
      mediaPlaylistUrl: variant?.url ?? det.manifestUrl,
      audioPlaylistUrl: variant?.audioUrl ?? det.audioUrl,
    };
  }
  return { jobId, detectionId: det.id, source, headers, filename: `${baseName(det)}.${outExtension(det)}` };
}
