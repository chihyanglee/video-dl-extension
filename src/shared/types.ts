export type StreamId = string; // hash(manifestUrl)

export type Encryption = 'none' | 'aes-128' | 'unsupported-drm';

/** Request headers the page sent for the media, replayed when we re-fetch it. */
export interface CapturedHeaders {
  referer?: string;
  origin?: string;
  userAgent?: string;
  authorization?: string;
  /** The origin the page sent `authorization` to: the only one it is replayed to. */
  authorizationOrigin?: string;
}

export interface Variant {
  url: string; // HLS: absolute media-playlist URL. DASH/file: source URL.
  bandwidth: number; // bits/s
  resolution?: string; // "1920x1080"
  codecs?: string;
  height?: number; // parsed from resolution, for sorting/labels
  repId?: string; // DASH Representation id (used to resolve segments at download)
  audioUrl?: string; // HLS demuxed audio: absolute media-playlist URL to mux in
}

export type DetectionKind = 'master' | 'media' | 'dash' | 'file';

export interface Detection {
  id: StreamId;
  tabId: number;
  manifestUrl: string; // HLS/DASH manifest URL, or the file URL for kind:'file'
  pageUrl: string;
  pageTitle: string;
  kind: DetectionKind;
  variants: Variant[]; // [single] for media-only / file
  durationSec?: number;
  bytes?: number; // known byte size (direct files, from Content-Length)
  encryption: Encryption;
  live: boolean;
  supported: boolean;
  unsupportedReason?: string;
  headers: CapturedHeaders;
  customName?: string; // user-edited base filename (no extension)
  detectedAt: number;
  // "Clear list": when the row was cleared (ms). It stays stored, but unlisted,
  // until the undo window closes (background/store.ts).
  clearedAt?: number;
  // Demuxed audio for the whole group when synthesized from loose sub-playlists
  // (no master observed); muxed in at download. Per-variant audioUrl wins.
  audioUrl?: string;
}

/** False for a row that "clear list" took out and that is only waiting out its undo window. */
export const isListed = (d: Pick<Detection, 'clearedAt'>): boolean => d.clearedAt === undefined;

// What to download, per source type. All of them run in the offscreen document;
// only HLS + DASH go through ffmpeg.
export type JobSource =
  | { type: 'hls'; mediaPlaylistUrl: string; audioPlaylistUrl?: string }
  | { type: 'dash'; mpdUrl: string; videoRepId: string }
  | { type: 'file'; url: string };

export interface DownloadJob {
  jobId: string;
  detectionId: StreamId;
  source: JobSource;
  headers: CapturedHeaders;
  filename: string;
}

export type JobPhase =
  | 'preparing' // sent to the service worker, not yet accepted by the offscreen document
  | 'queued' // handed to the offscreen document, waiting for its turn
  | 'manifest'
  | 'key'
  | 'segments'
  | 'remux'
  | 'saving'
  | 'done'
  | 'error'
  | 'cancelled';

/** True once a job will report nothing further. */
export function isTerminal(phase: JobPhase): boolean {
  return phase === 'done' || phase === 'error' || phase === 'cancelled';
}

export interface JobProgress {
  jobId: string;
  detectionId: StreamId;
  phase: JobPhase;
  fetched?: number;
  total?: number;
  percent?: number; // 0..100 overall best-effort
  received?: number; // bytes written so far (direct files: the only measure when the size is unknown)
  downloadId?: number; // chrome.downloads id of the saved file, on 'done' ("Show in folder")
  error?: string;
}

/** A job as the service worker records it (background/jobs.ts). */
export interface JobRecord {
  detection: Detection; // as it was when the download started
  progress: JobProgress;
  startedAt: number; // ms; tells a start the service worker never finished
}
