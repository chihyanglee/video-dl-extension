# Video DL Extension — MVP Spec

A Chrome (MV3) extension that detects non-DRM HLS video streams on any page, shows
them in a side panel with thumbnails + hover preview, and downloads a selected
stream as a clean `.mp4` using **ffmpeg.wasm** — entirely in-browser, no companion
app. This is the architecture model of Video DownloadHelper **v10** (which retired
its native companion app in Dec 2025).

---

## 1. Goal & Non-Goals

### Goal
Pure-extension HLS downloader. Vertical-slice smoke test that defines "done" for MVP:

> On a page playing a **non-DRM HLS (VOD)** stream, the extension detects it,
> lists it in the side panel with a thumbnail, lets the user pick a quality, and
> downloads it as a playable `.mp4` in the Downloads folder.

### Non-Goals (explicitly out of MVP)
- **No native companion app.** Pure extension + ffmpeg.wasm. Accept browser
  memory limits and Downloads-folder-only output.
- **No YouTube.** Out of scope (DASH cipher arms race + ToS).
- **No DRM.** SAMPLE-AES, Widevine, FairPlay → detected but flagged unsupported.
- **No live streams.** No `#EXT-X-ENDLIST` → flagged unsupported.
- **No re-encoding/format conversion.** Remux only (`-c copy`).
- **No MSE/blob reassembly** beyond HLS/DASH.

---

## 1b. Phase 2 Scope (current)

Phase 1 (HLS) is implemented. Phase 2 adds two source types:

### Direct files (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`)
- **Detect** via `webRequest.onHeadersReceived` where `details.type === 'media'`
  (genuine `<video>/<audio>` playback) and response `Content-Type` is `video/*`
  (excluding HLS/DASH manifest types). The `type === 'media'` filter is what
  separates a standalone file from HLS/DASH segments (fetched as
  `xmlhttprequest` via MSE), avoiding segment noise.
- Skip segment-like extensions (`.ts`, `.m4s`).
- **Download** (offscreen, **no ffmpeg**): a job like any other (§2.2), queued
  with the HLS/DASH ones. One `fetch` (cookies; no retry) streams the body into
  `jobs/<jobId>/file.<ext>` on disk (any size), then the same save hand-off.
  Not `chrome.downloads` on the URL itself: hotlink-protected CDNs require the
  page's `Referer`, and no `declarativeNetRequest` rule applies to the download
  manager's requests. `Referer` and `Authorization` as for every request
  (§2.1). Phases: `preparing` → `queued` → `saving` (the whole download) → `done`
  / `error` / `cancelled`; progress is the percent of `Content-Length`, or the
  bytes received when it is unknown. Size shown on the row from
  `Content-Length` (or the total in `Content-Range`).
- A direct-file `Detection` has `kind: 'file'`, a single variant, `encryption:
  'none'`, `supported: true`.

### DASH (`.mpd`) — static (VOD) only
- **Detect** via `Content-Type: application/dash+xml` or `.mpd` URL.
- **Parse** the MPD: video + audio `AdaptationSet`s, `Representation`s
  (bandwidth, resolution, codecs), `BaseURL`, and `SegmentTemplate` with
  `$Number$` (with `SegmentTimeline` or `@duration`-based numbering) and
  `$RepresentationID$`. Init segment from `initialization` template.
- **Supported subset:** `type="static"`, `SegmentTemplate` numbering. `SegmentBase`
  (byte-range single file) and `SegmentList` are out of phase 2; flagged
  unsupported. `type="dynamic"` (live) flagged unsupported.
- **Download** (offscreen): pick the chosen video Representation + the best audio
  Representation, fetch init+media segments for each, concat each track, then
  **ffmpeg mux**: `ffmpeg -i video -i audio -c copy out.mp4`.
- A DASH `Detection` has `kind: 'dash'`; `variants` = video Representations.

### HLS with alternate (demuxed) audio
- Some providers (e.g. X/Twitter `amplify_video`) serve **demuxed** HLS: the
  master lists video-only `#EXT-X-STREAM-INF` variants plus a separate audio
  rendition group via `#EXT-X-MEDIA:TYPE=AUDIO`. The video media playlists carry
  **no audio**; audio lives in its own media playlist.
- **Parse** the master's `#EXT-X-MEDIA:TYPE=AUDIO` renditions and map each video
  variant to its audio group (`AUDIO="<group-id>"`, preferring `DEFAULT=YES`).
  Each `Variant` carries the resolved `audioUrl` when audio is demuxed.
- **Download** (offscreen): when a variant has `audioUrl`, build the video track
  and audio track from their separate media playlists, then **ffmpeg mux**
  (`-c copy`) exactly like DASH. When audio is muxed into the video segments
  (no `audioUrl`), use the single-track remux path.
- **Dedup / grouping**: all playlists sharing a video id (`amplify_video/<id>` or
  `tweet_video/<id>`) collapse into **one** detection. If a master is observed it's
  authoritative (its variants + audio groups). If not — common on the X timeline,
  which fetches renditions directly — the detection is **synthesized** from the
  loose sub-playlists: video renditions become quality variants (resolution parsed
  from the URL) and the audio playlist is stored as the group's muxable audio. So
  one X video = one row with a quality picker, never one row per rendition, and it
  still downloads with sound.

### Out of phase 2 (still deferred)
- Native companion app.
- DASH `SegmentBase`/`SegmentList`, live DASH, multi-period MPDs (each is
  detected and flagged unsupported, never partially downloaded).

---

## 2. Architecture

Three execution contexts (MV3), each with a single responsibility:

```
┌─────────────────────┐     detection      ┌──────────────────────────┐
│  Service Worker      │  webRequest watch  │  Page network traffic     │
│  (background)        │◄───────────────────│  (.m3u8 + content-type)   │
│                      │                    └──────────────────────────┘
│  - detect .m3u8      │
│  - capture headers   │   chrome.storage.session (detections + headers)
│  - per-tab state     │◄──────────────────────────┐
│  - badge count       │                            │
│  - dispatch jobs     │                            │
└─────────┬───────────┘                             │
          │ start job (job spec)                    │ read detections
          ▼                                         │
┌─────────────────────┐                   ┌─────────┴────────────────┐
│  Offscreen Document  │   progress msgs   │  Side Panel (React)       │
│  (download worker)   │──────────────────▶│  - detected stream list   │
│                      │                   │  - lazy thumbnails (cached)│
│  - fetch manifest    │                   │  - hover preview (hls.js)  │
│  - fetch segments    │                   │  - quality dropdown        │
│  - fetch AES key     │                   │  - download button         │
│  - ffmpeg.wasm remux │                   │  - progress bars           │
│  - chrome.downloads  │                   └──────────────────────────┘
└─────────────────────┘
```

### 2.1 Service Worker (`src/background/`)
- **Detection**: `chrome.webRequest.onSendHeaders` (observational; MV3-legal) +
  `onHeadersReceived` to read response `Content-Type`. Match HLS by:
  - URL path ends in `.m3u8` (with/without query), **or**
  - response `Content-Type` ∈ {`application/vnd.apple.mpegurl`, `application/x-mpegurl`, `audio/mpegurl`}.
- **Header capture**: at detection, stash the page's `Referer`, `Origin`,
  `User-Agent` and any `Authorization` (with the origin it was sent to)
  alongside the detection.
- **Header replay** (`src/shared/request.ts`, the same for detection, jobs of
  every kind, thumbnails, preview and probe): cookies ride on
  `credentials: 'include'`; `Authorization` is sent wherever a header can be set
  (`fetch`, and hls.js via `xhrSetup`; a `<video>` element can't), but only to
  the origin the page sent it to, so a stream's segments or keys on another
  host (a CDN) are never handed the page's token; `Referer`,
  which `fetch` can't set, is the captured one, else the page URL, forced by a
  `declarativeNetRequest` session rule covering one URL (a single request) or
  the manifest's host (a player or a job). `Origin` and `User-Agent` are not
  replayed.
- **State**: detections keyed by `tabId` in `chrome.storage.session` (survives SW
  restart; cleared on tab close / navigation). Each detection has a stable id
  (hash of manifest URL). The SW is the **only writer**, and every write is one
  serialized read-modify-write. Readers (side panel, badge) watch
  `storage.onChanged`; there is no "detections changed" message.
- **Badge**: per-tab count of supported detections, derived from that same
  storage change.
- **Dispatch**: on download request from side panel, install the job's `Referer`
  rule (the job spec's headers already hold the effective `Referer`), create the offscreen document (if absent) and send it the **job spec**,
  resending until the document acknowledges it.
- **Job records**: the SW is the only writer of `job:<detectionId>`
  (`{ detection, progress }`), written like the detections.
- **No heavy work and no in-memory state in the SW** — Chrome stops it after
  ~30 s idle even while a download runs. It only detects, stores, routes; the
  offscreen document owns the job queue and closes itself when the queue is
  empty.

### 2.2 Offscreen Document (`src/offscreen/`)
Created via `chrome.offscreen.createDocument` with reason `WORKERS` (+ `BLOBS`).
Hosts the whole download pipeline because the SW would be killed mid-job (~30s
idle limit) and lacks DOM/stable Workers.

A direct file (§1b) is only step 6's kind of write (one response, into
`jobs/<jobId>/file.<ext>`) followed by step 8. Pipeline per HLS job:
1. **Fetch master/media playlist** (privileged extension fetch → bypasses page
   CORS; replays `Authorization`, and the job's rule sets `Referer`, §2.1).
2. If master → already resolved to chosen variant URL by side panel; fetch that
   media playlist.
3. **Parse media playlist**: segment URIs, `#EXT-X-MAP` (init segment for fMP4),
   `#EXT-X-KEY` (AES-128 method/URI/IV), `#EXTINF` durations, and
   `#EXT-X-BYTERANGE` (CMAF single-file playlists where every segment is a
   sub-range of one `.m4s`; implicit offsets continue from the prior range). The
   fetcher issues `Range` requests for ranged segments.
4. **Guard**: no `#EXT-X-ENDLIST` → abort as "live, unsupported".
   `METHOD=SAMPLE-AES` or unknown → abort "DRM, unsupported".
5. **Fetch AES keys** (if `METHOD=AES-128`) from the key URIs (same headers).
   Keys can rotate mid-playlist: each segment is decrypted with the
   `#EXT-X-KEY` in effect for it, and each distinct key is fetched once. An
   `#EXT-X-MAP` declared after a key is encrypted with that key too.
6. **Fetch all segments** with bounded concurrency + retry (see §5), decrypt
   them (Web Crypto), and append them in order to one file per track on disk:
   `jobs/<jobId>/{input,video,audio}.{ts,mp4}` in the extension's Origin
   Private File System (OPFS). Memory holds only the segments in flight.
7. **Remux** in a worker of its own: `ffmpeg -i <track> [-i <track>] -c copy
   out.mp4` (no re-encode). The tracks are mounted read-only (WORKERFS reads
   them lazily); `out.mp4` is an Emscripten device whose writes go straight
   into an OPFS file through a synchronous access handle (worker-only API). No
   `+faststart`: moving the index to the front would rewrite the whole file.
   Then the track files are deleted.
8. **Save**: `URL.createObjectURL(<OPFS out.mp4 File>)` → the SW calls
   `chrome.downloads.download({ url, filename })`, and deletes the job's
   directory once that download ends (link kept in `storage.session`).
9. **Progress**: broadcast `{ jobId, phase, fetched, total, percent }`; the SW
   records it in `job:<detectionId>` (`storage.session`), which the side panel
   watches, and on a terminal phase cleans up (rule; job files too, unless the
   job succeeded).
10. **Cleanup**: on failure or cancel the SW deletes the job's directory; at
    browser startup and extension install/update it deletes all of them.

ffmpeg core: **single-threaded** (`@ffmpeg/core`, no `SharedArrayBuffer`) → avoids
cross-origin-isolation (COOP/COEP) setup. CPU is light because we only remux.

### 2.3 Side Panel (`src/sidepanel/`, React + TS)
- Mirrors the active tab's detection list from `chrome.storage.session`
  (initial read + `storage.onChanged`).
- Renders a row per detection:
  - **Thumbnail** (lazy, on render, cached in `chrome.storage.local` by manifest id).
  - **Hover preview**: instantiate hls.js mini-player on `mouseenter`, destroy on
    `mouseleave`; single live instance at a time.
  - **Editable filename** (inline input, defaults to page title) persisted to the
    detection as `customName` (`RENAME_DETECTION`); used as the download filename.
    Output extension shown beside it (`.mp4`, or the file's own extension).
  - **Dismiss** button (✕) removes the row from the panel — UI-only, it deletes
    the detection from `storage.session` (`DISMISS_DETECTION`) and updates the
    badge; it does **not** touch any already-downloaded file. (A dismissed stream
    may reappear if the page re-requests its manifest.)
  - duration, est. size, quality **dropdown** (master variants), **Download** button.
  - Unsupported (live/DRM) rows greyed with reason badge, no download (still dismissable).
- **Progress**: live progress bar per active job. Jobs (HLS, DASH and direct
  files) are read from the SW's `job:*` records (each with a snapshot of its
  detection), so running and finished ones survive closing the panel.

### 2.4 Thumbnail / Preview detail
- Chrome `<video>` cannot play `.m3u8` natively → **hls.js** drives an off-DOM
  `<video>` fed via MSE. Its requests, like every thumbnail and preview request,
  replay the page's headers (§2.1).
- Because hls.js appends segments through MSE `appendBuffer`, captured frames are
  **same-origin → canvas not tainted** → `toDataURL()` works (the naive
  `<video src=segment>` approach would taint and throw).
- Thumbnail: seek to first keyframe (~0s, fallback ~10%), draw to `<canvas>`,
  export JPEG dataURL, cache.
- **Direct files**: a cross-origin `<video crossorigin>` would 403 on hotlink CDNs
  (no Referer) or taint the canvas (no CORS headers). So the thumbnail fetches the
  first 16 MiB via `fetchBlob` (host_permissions bypass CORS, DNR sets Referer) and
  plays from a same-origin `blob:` URL. The hover preview instead installs a
  lifetime-scoped Referer DNR rule and streams directly (no `Authorization`: a
  `<video>` can't send it; playback needs no CORS, so
  no full download).
- **DASH** has no dash.js, but still gets a thumbnail via **manual MSE**: parse the
  MPD, pick the smallest video Representation (fastest to fetch), fetch its init +
  first media segment ourselves, `appendBuffer` both into a `SourceBuffer`, seek,
  and capture. Feeding the bytes through MSE keeps the `<video>` same-origin (a
  `blob:` `MediaSource` URL) so the canvas isn't tainted — same trick hls.js uses.
  Best-effort: a cross-origin segment CDN without CORS, or an unsupported codec
  (`MediaSource.isTypeSupported`), falls back to the placeholder. No hover preview
  for DASH still (that would need a full player).

---

## 3. Detection → Data Model

```ts
type StreamId = string; // sha1(manifestUrl)

interface CapturedHeaders {
  referer?: string;
  origin?: string;
  userAgent?: string;
  cookie?: string;        // assembled via chrome.cookies for the manifest origin
  authorization?: string;
}

interface Variant {
  url: string;            // absolute media-playlist URL
  bandwidth: number;      // bits/s from #EXT-X-STREAM-INF
  resolution?: string;    // e.g. "1920x1080"
  codecs?: string;
}

interface Detection {
  id: StreamId;
  tabId: number;
  manifestUrl: string;
  pageUrl: string;
  pageTitle: string;
  kind: 'master' | 'media';
  variants: Variant[];        // [single] for media-only
  durationSec?: number;       // sum of #EXTINF (media playlist)
  encryption: 'none' | 'aes-128' | 'unsupported-drm';
  live: boolean;              // true if no #EXT-X-ENDLIST
  supported: boolean;         // false if live or unsupported-drm
  unsupportedReason?: string;
  headers: CapturedHeaders;
  detectedAt: number;
}
```

Manifest is fetched + parsed **once at detection** (cheap) to populate variants,
duration, encryption, live flag, and the supported flag. Thumbnail generated lazily.

### Job spec (SW → offscreen)
```ts
interface DownloadJob {
  jobId: string;
  detectionId: StreamId;
  source:
    | { type: 'hls'; mediaPlaylistUrl: string; audioPlaylistUrl?: string } // resolved chosen variant
    | { type: 'dash'; mpdUrl: string; videoRepId: string }
    | { type: 'file'; url: string };
  headers: CapturedHeaders;
  filename: string;           // sanitized; .mp4, or a direct file's own extension
}
```

---

## 4. Permissions (`manifest.json`)

```jsonc
{
  "manifest_version": 3,
  "permissions": [
    "webRequest",        // observational detection
    "storage",           // detections + thumbnail cache
    "downloads",         // save final mp4
    "offscreen",         // download worker host
    "sidePanel",         // UI
    "cookies",           // assemble auth cookies for fetch
    "tabs"               // active-tab title/url + per-tab badge
  ],
  "host_permissions": ["<all_urls>"]  // observe + privileged fetch on any site
}
```

> `<all_urls>` is the review-sensitive permission. Justified: must observe + fetch
> on arbitrary sites. Documented in store listing.

---

## 5. Reliability

- **Segment fetch concurrency**: 6 parallel (configurable const), queue the rest.
- **Retry**: 3 attempts per segment, exponential backoff (250ms × 2ⁿ), then fail job.
- **Progress**: report `fetched/total` segments during fetch phase, then a
  remux phase (indeterminate or ffmpeg progress callback).
- **No memory ceiling; a disk one instead.** No step holds the stream in
  memory: segments go to OPFS files as they arrive, ffmpeg reads those lazily
  and writes its output to OPFS directly, and Chrome copies that file into
  Downloads. Peak disk use is about twice the video's size (the tracks + the
  output while remuxing; then the output + its copy in Downloads); it counts
  against the extension's storage quota (by default a share of the disk).
  History: holding the stream in memory made peak memory a bit over twice the
  stream's size, and an 8.7 GB stream failed with "RangeError: Array buffer
  allocation failed". Before that, one `Worker.postMessage` per ffmpeg
  read/write failed past `0x7fe00000` bytes. Making a Blob per segment as it
  arrived also failed: past ~2 GiB, Chrome 159 returned unreadable Blobs.
- **Cancellation**: side panel can cancel a job → offscreen aborts fetches and
  terminates the ffmpeg worker (the only way to stop a running remux). Every
  remux runs on a fresh ffmpeg in a fresh worker.
- **Service-worker restarts**: a job must finish correctly with the SW stopped
  mid-download (covered by the `big` E2E case).
- **Offscreen document death** (e.g. out of memory): nothing can report the
  job's end, so the side panel checks that the document still exists once its
  jobs have been silent for 2 s. If not, it sends `CHECK_JOBS`; the service
  worker checks again, fails the jobs that can no longer end (a start gets 20 s)
  and releases their rules and files.

---

## 6. File Naming
- Base name: the user's rename, else the page title. Illegal filename chars
  (`\ / : * ? " < > |`) become `_`, whitespace is collapsed and trimmed, and the
  result is cut at 120 characters. If that leaves nothing: the hostname of the
  stream/file URL; `video` only when the URL has none.
- Extension: a direct file keeps its own (else `.mp4`); HLS and DASH are `.mp4`.
- The panel row shows exactly the name that will be saved (`sidepanel/plan.ts`).
- Collisions: rely on `chrome.downloads` default uniquifier.

---

## 7. Tech Stack
- **TypeScript** everywhere.
- **Vite + `@crxjs/vite-plugin`** — MV3 build, multi-entry (SW / offscreen /
  sidepanel), HMR, static wasm assets.
- **React** — side panel UI.
- **hls.js** — preview playback + manifest parsing.
- **@ffmpeg/ffmpeg + @ffmpeg/core** — single-threaded wasm, **bundled locally**
  (MV3 CSP forbids remote wasm/script).

---

## 8. Project Structure
```
video-dl-extension/
├─ SPEC.md
├─ package.json
├─ tsconfig.json
├─ vite.config.ts
├─ public/
│  └─ ffmpeg-core/          # bundled @ffmpeg/core wasm + js (local)
├─ src/
│  ├─ manifest.config.ts    # crxjs manifest definition
│  ├─ shared/
│  │  ├─ types.ts           # Detection, DownloadJob, messages
│  │  ├─ messages.ts        # typed message channel helpers
│  │  └─ m3u8.ts            # lightweight manifest parser (variants, key, endlist)
│  ├─ background/
│  │  ├─ index.ts           # SW entry: webRequest listeners, dispatch
│  │  ├─ detect.ts          # match + classify + capture headers
│  │  └─ store.ts           # per-tab detection state (storage.session)
│  ├─ offscreen/
│  │  ├─ offscreen.html
│  │  ├─ index.ts           # job runner: fetch → ffmpeg → download
│  │  ├─ fetcher.ts         # concurrent segment fetch + retry
│  │  └─ ffmpeg.ts          # ffmpeg.wasm load + remux
│  └─ sidepanel/
│     ├─ index.html
│     ├─ main.tsx
│     ├─ App.tsx
│     ├─ StreamRow.tsx       # row + quality dropdown + download/progress
│     ├─ HoverPreview.tsx    # hls.js mini-player
│     └─ thumbnail.ts        # hls.js → canvas → dataURL (cached)
└─ ...
```

---

## 9. Build Sequence (incremental, each verifiable)

1. **Scaffold**: Vite + @crxjs + React + manifest; empty SW, side panel "hello",
   offscreen stub. Loads unpacked in Chrome. ✅ extension installs.
2. **Detection**: webRequest listeners → log detected `.m3u8`. ✅ console shows
   manifest URLs + headers on an HLS page.
3. **Parse + classify**: `m3u8.ts` parses master/media; populate `Detection`
   (variants, duration, encryption, live). ✅ correct classification on test
   streams (VOD-TS, VOD-fMP4, AES-128, live, master multi-variant).
4. **Side panel list**: render detections for active tab + badge count. ✅ rows
   appear, live/DRM greyed.
5. **Thumbnails**: lazy hls.js → canvas → cached dataURL. ✅ thumbnail per row.
6. **Hover preview**: on-hover hls.js mini-player. ✅ plays on hover, tears down.
7. **Download pipeline (TS, unencrypted)**: offscreen fetch + ffmpeg remux + save.
   ✅ **smoke test passes** — playable mp4.
8. **AES-128**: key fetch + ffmpeg decrypt. ✅ encrypted VOD → playable mp4.
9. **fMP4**: `#EXT-X-MAP` init segment handling. ✅ CMAF VOD → playable mp4.
10. **Progress + retry + cancel**: per-job progress bar, retry/backoff, cancel.
    ✅ progress updates; flaky segment recovers; cancel stops cleanly.

---

## 10. Open Risks (acknowledged)
- **wasm memory OOM** on long streams — accepted MVP limit; clear error on failure.
- **`<all_urls>`** store-review friction — documented justification.
- **Sites with anti-bot / token-expiring segment URLs** — captured headers may go
  stale between detection and download; surface failure, don't hang.
- **ffmpeg.wasm cold-load** (~25-30MB) latency on first download — load lazily on
  first job, show "preparing" state.
