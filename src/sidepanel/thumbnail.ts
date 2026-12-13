import Hls from 'hls.js';
import { buildSegmentUrls, parseMpd } from '../shared/mpd';
import { hostFilter, refererFor, withRefererRule } from '../shared/request';
import type { Detection } from '../shared/types';
import { fetchBlob } from './fetch';
import { getCachedThumb, setCachedThumb } from './thumbnail-cache';

// Poster thumbnails: load the stream into a detached <video>, seek a little way
// in, and draw that frame to a canvas. The video's source has to be same-origin
// (a blob: or MediaSource URL we fed ourselves) or the canvas is tainted and
// can't be read back — which is why every strategy fetches the bytes itself.
// All of it is best-effort: a rejection leaves the row's placeholder in place.

const TIMEOUT_MS = 15_000;

// A direct file's thumbnail needs only its start, not the whole (maybe
// multi-GB) file.
// shortcut: an MP4 whose index (moov) sits at the end of a file bigger than
// this gets no thumbnail; fetch the tail too if that turns out to matter.
const FILE_THUMB_BYTES = 16 * 2 ** 20;

/** What a strategy gets to work with (see captureFrame). */
interface Capture {
  video: HTMLVideoElement;
  /** Jump to the frame to capture; call once the video can seek. */
  seek(): void;
  /** Give up, for errors the <video> itself won't raise. */
  fail(e: unknown): void;
}

/**
 * Run one capture: `attach` gives the video its source (calling `seek` when it
 * is ready) and returns how to tear that source down. Resolves with a JPEG
 * data URL of the frame; rejects on error, timeout, or a tainted canvas.
 */
function captureFrame(attach: (capture: Capture) => () => void): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;

    let detach = (): void => {};
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      finish();
    };
    const fail = (e: unknown): void => settle(() => reject(e instanceof Error ? e : new Error(String(e))));
    const timer = setTimeout(() => fail(new Error('thumbnail timeout')), TIMEOUT_MS);

    video.addEventListener('error', () => fail(new Error('video error')), { once: true });
    video.addEventListener(
      'seeked',
      () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = video.videoWidth || 320;
          canvas.height = video.videoHeight || 180;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no 2d context');
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.6); // throws on a tainted canvas
          settle(() => resolve(dataUrl));
        } catch (e) {
          fail(e);
        }
      },
      { once: true },
    );
    const seek = (): void => {
      // A hair in, to land on a real frame (frame 0 is often black).
      if (!settled) video.currentTime = Math.min(1, (video.duration || 2) / 10);
    };

    try {
      detach = attach({ video, seek, fail });
    } catch (e) {
      fail(e);
    }
  });
}

/** HLS: hls.js feeds MSE, so the frame stays same-origin. */
function hlsThumbnail(playlistUrl: string): Promise<string> {
  return captureFrame(({ video, seek, fail }) => {
    if (!Hls.isSupported()) throw new Error('HLS not supported');
    const hls = new Hls({
      xhrSetup: (xhr) => {
        xhr.withCredentials = true;
      },
    });
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (data.fatal) fail(new Error(`hls: ${data.details}`));
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      video.addEventListener('loadeddata', seek, { once: true });
      video.play().catch(() => void 0);
    });
    hls.loadSource(playlistUrl);
    hls.attachMedia(video);
    return () => hls.destroy();
  });
}

/** Direct file: play the start of it from a blob: URL. */
async function fileThumbnail(det: Detection): Promise<string> {
  const blob = await fetchBlob(det.manifestUrl, refererFor(det), { maxBytes: FILE_THUMB_BYTES });
  return captureFrame(({ video, seek }) => {
    const url = URL.createObjectURL(blob);
    video.preload = 'metadata';
    video.addEventListener('loadeddata', seek, { once: true });
    video.src = url;
    return () => URL.revokeObjectURL(url);
  });
}

/**
 * DASH without dash.js: fetch the init + first media segment of the smallest
 * video Representation and append them to a MediaSource ourselves. An
 * unsupported codec or a CORS-less segment CDN rejects.
 */
async function dashThumbnail(det: Detection): Promise<string> {
  const mpdRes = await fetch(det.manifestUrl, { credentials: 'include' });
  if (!mpdRes.ok) throw new Error(`mpd HTTP ${mpdRes.status}`);
  const mpd = parseMpd(await mpdRes.text(), det.manifestUrl);
  const rep = mpd.video[mpd.video.length - 1]; // smallest = fastest to fetch
  if (!rep) throw new Error('no video representation');

  const mime = `${rep.mimeType ?? 'video/mp4'}; codecs="${rep.codecs ?? ''}"`;
  if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
    throw new Error(`unsupported codec: ${mime}`);
  }
  const { initUrl, mediaUrls } = buildSegmentUrls(rep, mpd.durationSec);
  if (!mediaUrls.length) throw new Error('no segments');
  const parts: ArrayBuffer[] = [];
  for (const url of [...(initUrl ? [initUrl] : []), mediaUrls[0]]) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`segment HTTP ${res.status}`);
    parts.push(await res.arrayBuffer());
  }

  return captureFrame(({ video, seek, fail }) => {
    const source = new MediaSource();
    source.addEventListener(
      'sourceopen',
      () => {
        try {
          const buffer = source.addSourceBuffer(mime);
          let next = 0;
          const appendNext = (): void => {
            try {
              if (next < parts.length) return buffer.appendBuffer(parts[next++]);
              source.endOfStream();
              if (video.readyState >= 1) seek();
              else video.addEventListener('loadedmetadata', seek, { once: true });
            } catch (e) {
              fail(e); // also lands here if the capture already ended and closed the source
            }
          };
          buffer.addEventListener('updateend', appendNext);
          buffer.addEventListener('error', () => fail(new Error('sourcebuffer error')));
          appendNext();
        } catch (e) {
          fail(e);
        }
      },
      { once: true },
    );
    const url = URL.createObjectURL(source);
    video.src = url;
    return () => URL.revokeObjectURL(url);
  });
}

function generate(det: Detection): Promise<string> {
  // hls.js and the DASH path make several requests (playlists, segments), so
  // their Referer rule covers the manifest's whole host — where most CDNs
  // serve the segments from too.
  const onHost = (fn: () => Promise<string>): Promise<string> =>
    withRefererRule(hostFilter(det.manifestUrl), refererFor(det), fn);
  switch (det.kind) {
    case 'file':
      return fileThumbnail(det);
    case 'dash':
      return onHost(() => dashThumbnail(det));
    default:
      return onHost(() => hlsThumbnail(det.variants[0]?.url ?? det.manifestUrl));
  }
}

/** A JPEG data URL for the detection's poster frame, cached by detection id. */
export async function thumbnailFor(det: Detection): Promise<string> {
  const cached = await getCachedThumb(det.id);
  if (cached) return cached;
  const dataUrl = await generate(det);
  await setCachedThumb(det.id, dataUrl);
  return dataUrl;
}
