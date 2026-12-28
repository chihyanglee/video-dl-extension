// What a download will be called and what its job fetches. The row and the job
// both ask here, so the row shows exactly what gets saved. Pure, so it can be tested.
import { fileExt } from '../shared/file';
import { refererFor } from '../shared/request';
import type { Detection, DownloadJob, JobSource, Variant } from '../shared/types';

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
