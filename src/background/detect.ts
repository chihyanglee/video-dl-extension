import { fileExt } from '../shared/file';
import { PAUSE_KEY } from '../shared/storage';
import type { CapturedHeaders } from '../shared/types';
import { classifyDash, classifyFile, classifyHls, type Candidate } from './classify';

// Spots candidate media requests with webRequest (observational only in MV3:
// no blocking) and hands each to classify.ts, which decides what it really is.

const HLS_CONTENT_TYPES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
];
const DASH_CONTENT_TYPES = ['application/dash+xml'];

// Segment extensions never count as a direct file, so HLS/DASH fMP4/TS segments
// don't register as standalone downloads.
const SEGMENT_EXT = /\.(ts|m4s|m4a|aac|vtt)($|\?)/i;

function looksLikeHlsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /\.m3u8($|\?)/i.test(u.pathname + u.search) || /\.m3u8/i.test(u.pathname);
  } catch {
    return false;
  }
}

function looksLikeDashUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /\.mpd($|\?)/i.test(u.pathname + u.search);
  } catch {
    return false;
  }
}

// requestId -> the page's request headers, held from onBeforeSendHeaders until
// the response headers arrive. Requests that end without response headers
// (cache hit, cancel, network error) would otherwise pile up, so the map is
// capped and the oldest entries are dropped.
const pendingHeaders = new Map<string, CapturedHeaders>();
const MAX_PENDING = 500;

function rememberHeaders(requestId: string, url: string, arr: chrome.webRequest.HttpHeader[] | undefined): void {
  const h: CapturedHeaders = {};
  for (const { name, value } of arr ?? []) {
    if (!value) continue;
    const n = name.toLowerCase();
    if (n === 'referer') h.referer = value;
    else if (n === 'origin') h.origin = value;
    else if (n === 'user-agent') h.userAgent = value;
    else if (n === 'authorization') {
      h.authorization = value;
      h.authorizationOrigin = new URL(url).origin;
    }
  }
  pendingHeaders.set(requestId, h);
  if (pendingHeaders.size > MAX_PENDING) {
    for (const oldest of pendingHeaders.keys()) {
      pendingHeaders.delete(oldest);
      if (pendingHeaders.size <= MAX_PENDING / 2) break;
    }
  }
}

function takeHeaders(requestId: string): CapturedHeaders {
  const h = pendingHeaders.get(requestId) ?? {};
  pendingHeaders.delete(requestId);
  return h;
}

// Detection can be paused from the side panel; the flag lives in storage.local
// so it survives service-worker restarts. It is a Promise because the request
// that wakes the worker can arrive before the flag has been read back.
let paused: Promise<boolean> = Promise.resolve(false);

function watchPaused(): void {
  paused = chrome.storage.local.get(PAUSE_KEY).then(
    (r) => !!r[PAUSE_KEY],
    () => false,
  );
  chrome.storage.local.onChanged.addListener((changes) => {
    if (PAUSE_KEY in changes) paused = Promise.resolve(!!changes[PAUSE_KEY].newValue);
  });
}

export function registerDetection(): void {
  watchPaused();

  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0) return; // not a tab (e.g. our own fetch)
      rememberHeaders(details.requestId, details.url, details.requestHeaders);
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders', 'extraHeaders'],
  );

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0) return;
      const headers = takeHeaders(details.requestId); // always, or the entry leaks
      if (details.initiator?.startsWith('chrome-extension://')) return; // our own fetch

      const responseHeader = (name: string) =>
        details.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
      const ct = responseHeader('content-type')?.toLowerCase();

      const isHls = looksLikeHlsUrl(details.url) || HLS_CONTENT_TYPES.some((t) => ct?.includes(t));
      const isDash = looksLikeDashUrl(details.url) || DASH_CONTENT_TYPES.some((t) => ct?.includes(t));
      // Direct file: a genuine <video>/<audio> media load (not an MSE segment,
      // which arrives as xmlhttprequest). The media-element load + a video file
      // extension is the real signal; content-type is only a fallback, because
      // some CDNs serve .mp4 as application/octet-stream (e.g. lurl.cc) and the
      // file would never register if we hard-required a video/* content-type.
      const isFile =
        details.type === 'media' &&
        !SEGMENT_EXT.test(details.url) &&
        (!!fileExt(details.url) ||
          (!!ct && (ct.startsWith('video/') || ct.includes('mp4') || ct.includes('webm'))));
      if (!isHls && !isDash && !isFile) return;

      const candidate: Candidate = {
        url: details.url,
        tabId: details.tabId,
        pageUrl: details.initiator ?? details.url,
        headers,
      };
      void paused.then((isPaused) => {
        if (isPaused) return;
        if (isHls) return classifyHls(candidate);
        if (isDash) return classifyDash(candidate);
        // A ranged reply's Content-Length is the range; the file's size is the
        // total in "Content-Range: bytes 0-99/1234".
        const total = /\/(\d+)\s*$/.exec(responseHeader('content-range') ?? '')?.[1];
        const length = Number(total ?? responseHeader('content-length'));
        return classifyFile({ ...candidate, contentLength: length || undefined });
      });
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders'],
  );
}
