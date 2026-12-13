import { parseMedia, type SegmentRef } from '../shared/m3u8';
import { onMessage, send } from '../shared/messages';
import { buildSegmentUrls, parseMpd, type DashRep } from '../shared/mpd';
import type { DownloadJob, JobPhase, JobProgress, JobSource } from '../shared/types';
import { decryptSegment, importAesKey, parseIv } from './decrypt';
import { fetchBytes, mapPool } from './fetcher';
import { muxToMp4, type MuxInput } from './ffmpeg';

// The offscreen document: runs download jobs. It exists only while there is
// work — the service worker creates it for a job, and it closes itself when
// its queue drains (which also frees ffmpeg's wasm heap).
//
//   job → fetch the tracks (hlsInputs / dashInputs) → muxToMp4 → save

const FETCH_CONCURRENCY = 6;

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
 * Fetch `refs` (a few at a time) and join them, in order, into one Blob.
 *
 * The parts are held as byte arrays and become ONE Blob at the end. Making a
 * Blob per part as it arrives would spare this page's heap, but it is not
 * reliable: past ~2 GiB of such Blobs, Chrome 159 hands back unreadable ones
 * (NotReadableError / "network error" on read, on most runs of the `big` E2E
 * case). One Blob from the arrays passed every run.
 */
async function fetchParts(
  job: DownloadJob,
  refs: SegmentRef[],
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
  decrypt: (bytes: Uint8Array, ref: SegmentRef, index: number) => Promise<Uint8Array> = async (b) => b,
): Promise<Blob> {
  let fetched = 0;
  const parts = await mapPool(refs, FETCH_CONCURRENCY, async (ref, i) => {
    const bytes = await decrypt(await fetchBytes(ref, job.headers, signal), ref, i);
    signal.throwIfAborted(); // the job ended while this part was in flight
    onProgress(++fetched, refs.length);
    return bytes;
  });
  return new Blob(parts as BlobPart[]);
}

async function fetchText(job: DownloadJob, url: string, signal: AbortSignal): Promise<string> {
  return new TextDecoder().decode(await fetchBytes({ url }, job.headers, signal));
}

// --- HLS ------------------------------------------------------------------

/** One media playlist → one track; `name`'s extension tells ffmpeg the container. */
async function hlsTrack(
  job: DownloadJob,
  playlistUrl: string,
  name: string,
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
): Promise<MuxInput> {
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
  const data = await fetchParts(job, [...init, ...media.segments], signal, onProgress, async (bytes, ref, i) => {
    if (!ref.key) return bytes;
    const sequence = media.mediaSequence + Math.max(0, i - init.length);
    return decryptSegment(await keyFor(ref.key.uri), parseIv(ref.key.iv, sequence), bytes);
  });
  return { name: `${name}.${init.length ? 'mp4' : 'ts'}`, data };
}

async function hlsInputs(
  job: DownloadJob,
  source: Extract<JobSource, { type: 'hls' }>,
  signal: AbortSignal,
): Promise<MuxInput[]> {
  // Muxed audio (typical HLS): a single track.
  if (!source.audioPlaylistUrl) {
    return [await hlsTrack(job, source.mediaPlaylistUrl, 'input', signal, segmentProgress(job, 5, 78))];
  }
  // Demuxed audio (e.g. X/Twitter): video and audio are separate playlists.
  return [
    await hlsTrack(job, source.mediaPlaylistUrl, 'video', signal, segmentProgress(job, 5, 55)),
    await hlsTrack(job, source.audioPlaylistUrl, 'audio', signal, segmentProgress(job, 55, 78)),
  ];
}

// --- DASH -----------------------------------------------------------------

async function dashTrack(
  job: DownloadJob,
  rep: DashRep,
  durationSec: number,
  name: string,
  signal: AbortSignal,
  onProgress: (fetched: number, total: number) => void,
): Promise<MuxInput> {
  // SegmentTemplate yields whole-file segment URLs (no byte ranges).
  const { initUrl, mediaUrls } = buildSegmentUrls(rep, durationSec);
  if (!mediaUrls.length) throw new Error(`No ${name} segments resolved`);
  const refs = [...(initUrl ? [initUrl] : []), ...mediaUrls].map((url) => ({ url }));
  return { name: `${name}.mp4`, data: await fetchParts(job, refs, signal, onProgress) };
}

async function dashInputs(
  job: DownloadJob,
  source: Extract<JobSource, { type: 'dash' }>,
  signal: AbortSignal,
): Promise<MuxInput[]> {
  const mpd = parseMpd(await fetchText(job, source.mpdUrl, signal), source.mpdUrl);
  if (!mpd.supported) throw new Error(mpd.reason ?? 'Unsupported DASH');
  const video = mpd.video.find((r) => r.id === source.videoRepId) ?? mpd.video[0];
  if (!video) throw new Error('No video representation');
  const audio = mpd.audio[0]; // best audio (sorted highest bandwidth first)

  if (!audio) {
    return [await dashTrack(job, video, mpd.durationSec, 'input', signal, segmentProgress(job, 5, 78))];
  }
  return [
    await dashTrack(job, video, mpd.durationSec, 'video', signal, segmentProgress(job, 5, 55)),
    await dashTrack(job, audio, mpd.durationSec, 'audio', signal, segmentProgress(job, 55, 78)),
  ];
}

// --- one job --------------------------------------------------------------

async function runJob(job: DownloadJob, controller: AbortController): Promise<void> {
  const { signal } = controller;
  try {
    signal.throwIfAborted(); // cancelled while it was queued
    void report(job, 'manifest', { percent: 1 });
    const inputs =
      job.source.type === 'hls'
        ? await hlsInputs(job, job.source, signal)
        : await dashInputs(job, job.source, signal);

    void report(job, 'remux', { percent: 80 });
    const mp4 = await muxToMp4(inputs, signal);

    void report(job, 'saving', { percent: 95 });
    // Offscreen documents have no chrome.downloads; the service worker (same
    // origin, so it can resolve our blob: URL) starts the download and replies.
    const url = URL.createObjectURL(mp4);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const saved = await send({ type: 'OFFSCREEN_SAVE', url, filename: job.filename });
    if (!saved?.ok) throw new Error(saved?.error ?? 'download failed');

    await report(job, 'done', { percent: 100 });
  } catch (e) {
    // Whatever was thrown, a job the user cancelled ends as "cancelled".
    const cancelled = signal.aborted;
    // One part failing leaves the others in flight; stop them, or they would
    // report progress for a job that is over.
    controller.abort();
    await report(job, cancelled ? 'cancelled' : 'error', cancelled ? {} : { error: String(e) });
  }
}

// --- job queue ------------------------------------------------------------
// One ffmpeg instance with fixed FS paths → jobs run one at a time.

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
      return undefined; // not ours alone: direct-file jobs live in the side panel

    default:
      return undefined;
  }
});
