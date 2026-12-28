import { parseMedia, type SegmentRef } from '../shared/m3u8';
import { onMessage, send } from '../shared/messages';
import { buildSegmentUrls, parseMpd, type DashRep } from '../shared/mpd';
import { jobDir } from '../shared/jobFiles';
import { authHeaders } from '../shared/request';
import type { DownloadJob, JobPhase, JobProgress, JobSource } from '../shared/types';
import { decryptSegment, importAesKey, parseIv } from './decrypt';
import { fetchBytes } from './fetcher';
import { muxToMp4 } from './ffmpeg';

// The offscreen document: runs download jobs. It exists only while there is
// work — the service worker creates it for a job, and it closes itself when
// its queue drains.
//
//   job → fetch the tracks into files (hlsInputs / dashInputs) → muxToMp4 → save
//   direct file → stream it into a file (fetchDirect) → save
//
// Every byte goes through files on disk (shared/jobFiles.ts), never one big
// buffer: a download can be bigger than the memory Chrome will give a page.

const FETCH_CONCURRENCY = 6;
const OUTPUT = 'out.mp4';
// A direct file of unknown size reports its byte count at most this often.
const BYTES_EVERY_MS = 500;

// --- progress -------------------------------------------------------------

function report(job: DownloadJob, phase: JobPhase, extra: Partial<JobProgress> = {}) {
  const progress: JobProgress = { jobId: job.jobId, detectionId: job.detectionId, phase, ...extra };
  return send({ type: 'JOB_PROGRESS', progress });
}

/** Progress callback for one track's fetch, mapped onto `from`..`to` percent of the job. */
function segmentProgress(job: DownloadJob, from: number, to: number) {
  return (fetched: number, total: number): void =>
    void report(job, 'segments', {
      fetched,
      total,
      percent: Math.round(from + (fetched / total) * (to - from)),
    });
}

// --- fetching a track -----------------------------------------------------

/**
 * Fetch `refs` (a few at a time) and write them, in order, into `file` — on
 * disk, so a track of any size costs only the parts in flight in memory.
 */
async function fetchToFile(
  job: DownloadJob,
  refs: SegmentRef[],
  file: FileSystemFileHandle,
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
  decrypt: (bytes: Uint8Array, ref: SegmentRef, index: number) => Promise<Uint8Array> = async (b) => b,
): Promise<void> {
  const writer = await file.createWritable();
  try {
    // Up to FETCH_CONCURRENCY parts in flight, written strictly in order.
    const inFlight: Promise<Uint8Array>[] = [];
    let next = 0;
    const startNext = (): void => {
      if (next >= refs.length) return;
      const i = next++;
      const part = fetchBytes(refs[i], job.headers, signal).then((bytes) => decrypt(bytes, refs[i], i));
      part.catch(() => void 0); // awaited in turn below; not unhandled meanwhile
      inFlight.push(part);
    };
    while (next < Math.min(FETCH_CONCURRENCY, refs.length)) startNext();
    for (let written = 1; inFlight.length; written++) {
      const bytes = await inFlight.shift()!;
      signal.throwIfAborted();
      await writer.write(bytes as Uint8Array<ArrayBuffer>);
      onProgress(written, refs.length);
      startNext();
    }
    await writer.close();
  } catch (e) {
    await writer.abort().catch(() => void 0);
    throw e;
  }
}

async function fetchText(job: DownloadJob, url: string, signal: AbortSignal): Promise<string> {
  return new TextDecoder().decode(await fetchBytes({ url }, job.headers, signal));
}

// --- HLS ------------------------------------------------------------------

/** One media playlist → one track file in `dir`; returns its name, whose
 *  extension tells ffmpeg the container. */
async function hlsTrack(
  job: DownloadJob,
  playlistUrl: string,
  dir: FileSystemDirectoryHandle,
  base: string,
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
): Promise<string> {
  const media = parseMedia(await fetchText(job, playlistUrl, signal), playlistUrl);
  if (!media.endlist) throw new Error('Live stream — not supported');
  if (media.encryption === 'unsupported-drm') throw new Error('DRM-protected — not supported');
  if (!media.segments.length) throw new Error('No segments found');

  // AES-128 keys can rotate mid-playlist: every part names its own key, and
  // each distinct key is fetched once.
  const keys = new Map<string, Promise<CryptoKey>>();
  const keyFor = (uri: string): Promise<CryptoKey> => {
    let key = keys.get(uri);
    if (!key) {
      key = fetchBytes({ url: uri }, job.headers, signal).then(importAesKey);
      keys.set(uri, key);
    }
    return key;
  };
  if (media.encryption === 'aes-128') void report(job, 'key');

  // The init segment (fMP4) goes first. It shares the first segment's sequence
  // number; that only matters as its IV fallback, and an encrypted init has to
  // carry an explicit IV anyway.
  const init = media.initSegment ? [media.initSegment] : [];
  const name = `${base}.${init.length ? 'mp4' : 'ts'}`;
  const file = await dir.getFileHandle(name, { create: true });
  await fetchToFile(job, [...init, ...media.segments], file, signal, onProgress, async (bytes, ref, i) => {
    if (!ref.key) return bytes;
    const sequence = media.mediaSequence + Math.max(0, i - init.length);
    return decryptSegment(await keyFor(ref.key.uri), parseIv(ref.key.iv, sequence), bytes);
  });
  return name;
}

async function hlsInputs(
  job: DownloadJob,
  source: Extract<JobSource, { type: 'hls' }>,
  dir: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<string[]> {
  // Muxed audio (typical HLS): a single track.
  if (!source.audioPlaylistUrl) {
    return [await hlsTrack(job, source.mediaPlaylistUrl, dir, 'input', signal, segmentProgress(job, 5, 78))];
  }
  // Demuxed audio (e.g. X/Twitter): video and audio are separate playlists.
  return [
    await hlsTrack(job, source.mediaPlaylistUrl, dir, 'video', signal, segmentProgress(job, 5, 55)),
    await hlsTrack(job, source.audioPlaylistUrl, dir, 'audio', signal, segmentProgress(job, 55, 78)),
  ];
}

// --- DASH -----------------------------------------------------------------

async function dashTrack(
  job: DownloadJob,
  rep: DashRep,
  durationSec: number,
  dir: FileSystemDirectoryHandle,
  base: string,
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
): Promise<string> {
  // SegmentTemplate yields whole-file segment URLs (no byte ranges).
  const { initUrl, mediaUrls } = buildSegmentUrls(rep, durationSec);
  if (!mediaUrls.length) throw new Error(`No ${base} segments resolved`);
  const refs = [...(initUrl ? [initUrl] : []), ...mediaUrls].map((url) => ({ url }));
  const name = `${base}.mp4`;
  await fetchToFile(job, refs, await dir.getFileHandle(name, { create: true }), signal, onProgress);
  return name;
}

async function dashInputs(
  job: DownloadJob,
  source: Extract<JobSource, { type: 'dash' }>,
  dir: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<string[]> {
  const mpd = parseMpd(await fetchText(job, source.mpdUrl, signal), source.mpdUrl);
  if (!mpd.supported) throw new Error(mpd.reason ?? 'Unsupported DASH');
  const video = mpd.video.find((r) => r.id === source.videoRepId) ?? mpd.video[0];
  if (!video) throw new Error('No video representation');
  const audio = mpd.audio[0]; // best audio (sorted highest bandwidth first)

  if (!audio) {
    return [await dashTrack(job, video, mpd.durationSec, dir, 'input', signal, segmentProgress(job, 5, 78))];
  }
  return [
    await dashTrack(job, video, mpd.durationSec, dir, 'video', signal, segmentProgress(job, 5, 55)),
    await dashTrack(job, audio, mpd.durationSec, dir, 'audio', signal, segmentProgress(job, 55, 78)),
  ];
}

// --- direct file ----------------------------------------------------------

/** Stream the file into `dir`, no ffmpeg. 'saving' covers the whole download. */
async function fetchDirect(
  job: DownloadJob,
  url: string,
  dir: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<{ name: string; received: number }> {
  void report(job, 'saving'); // no percent yet: an indeterminate bar
  // Chrome types the File by its name, and renames a typeless download to .txt.
  const name = `file${job.filename.slice(job.filename.lastIndexOf('.'))}`;
  const res = await fetch(url, { headers: authHeaders(job.headers), credentials: 'include', signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let received = 0;
  let last = -1;
  let lastAt = 0;
  // Each report can cost a storage write: only when something visible moves.
  const progress = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      received += chunk.length;
      const percent = total ? Math.round((received / total) * 100) : 0;
      // Without a Content-Length the percent stays 0: the bytes are the progress.
      if (total ? percent !== last : Date.now() - lastAt >= BYTES_EVERY_MS) {
        last = percent;
        lastAt = Date.now();
        void report(job, 'saving', { percent, received });
      }
      out.enqueue(chunk);
    },
  });
  const file = await dir.getFileHandle(name, { create: true });
  await res.body.pipeThrough(progress).pipeTo(await file.createWritable());
  return { name, received };
}

// --- one job --------------------------------------------------------------

/** HLS / DASH: fetch the tracks and remux them into OUTPUT. */
async function buildMp4(
  job: DownloadJob,
  source: Exclude<JobSource, { type: 'file' }>,
  dir: FileSystemDirectoryHandle,
  signal: AbortSignal,
): Promise<void> {
  void report(job, 'manifest', { percent: 1 });
  const inputs =
    source.type === 'hls'
      ? await hlsInputs(job, source, dir, signal)
      : await dashInputs(job, source, dir, signal);

  void report(job, 'remux', { percent: 80 });
  await muxToMp4(dir, inputs, OUTPUT, signal);
  // Free their disk space before Chrome copies the output into Downloads.
  for (const name of inputs) await dir.removeEntry(name);

  void report(job, 'saving', { percent: 95 });
}

async function runJob(job: DownloadJob, controller: AbortController): Promise<void> {
  const { signal } = controller;
  try {
    signal.throwIfAborted(); // cancelled while it was queued
    const dir = await jobDir(job.jobId);
    let output = OUTPUT;
    let received: number | undefined; // direct files only
    if (job.source.type === 'file') {
      ({ name: output, received } = await fetchDirect(job, job.source.url, dir, signal));
    } else {
      await buildMp4(job, job.source, dir, signal);
    }
    // Offscreen documents have no chrome.downloads; the service worker (same
    // origin, so it can resolve our blob: URL) starts the download, and deletes
    // the job's files once Chrome has copied the output (a File on disk) away.
    const url = URL.createObjectURL(await (await dir.getFileHandle(output)).getFile());
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const saved = await send({ type: 'SAVE_JOB_OUTPUT', url, filename: job.filename, jobId: job.jobId });
    if (!saved?.ok) throw new Error(saved?.error ?? 'download failed');

    await report(job, 'done', { percent: 100, received, downloadId: saved.downloadId });
  } catch (e) {
    // Whatever was thrown, a job the user cancelled ends as "cancelled". (The
    // service worker deletes the job's files when it sees that.)
    const cancelled = signal.aborted;
    // One part failing leaves the others in flight; stop them, or they would
    // report progress for a job that is over.
    controller.abort();
    await report(job, cancelled ? 'cancelled' : 'error', cancelled ? {} : { error: String(e) });
  }
}

// --- job queue ------------------------------------------------------------
// Jobs run one at a time: in parallel they would only split the bandwidth, and
// each holds its whole stream on disk.

const controllers = new Map<string, AbortController>(); // queued + running jobs
let queue: Promise<void> = Promise.resolve();
let closing = false;

function enqueue(job: DownloadJob): void {
  const controller = new AbortController();
  controllers.set(job.jobId, controller); // registered now so cancel works while queued
  queue = queue
    .then(() => runJob(job, controller))
    .then(() => {
      controllers.delete(job.jobId);
      if (controllers.size > 0) return;
      closing = true;
      window.close();
    });
}

onMessage((msg) => {
  switch (msg.type) {
    case 'OFFSCREEN_START':
      // Once closing, stay silent: the service worker gets no ack, retries, and
      // a fresh document takes the job.
      if (closing) return undefined;
      enqueue(msg.job);
      return { ok: true };

    case 'CANCEL_DOWNLOAD':
      controllers.get(msg.jobId)?.abort();
      return undefined; // no reply needed: the job's "cancelled" progress is the answer

    default:
      return undefined;
  }
});
