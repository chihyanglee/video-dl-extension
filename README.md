# Video DL — Stream Downloader (Chrome MV3)

A pure-extension Chrome (Manifest V3) video downloader. It detects **non-DRM HLS
and DASH streams plus direct video files** on any page, lists them in a side
panel with **thumbnails + on-hover preview**, and downloads a chosen HLS or DASH
quality as a clean **`.mp4`** using **ffmpeg.wasm** (a direct file is saved as it
is) — entirely in the browser, **no companion app required**.

This mirrors the architecture of Video DownloadHelper **v10**, which retired its
native companion app (CoApp) in December 2025 and moved the muxing into
ffmpeg.wasm in the browser.

> Scope, reliability and known limits are specified in [`SPEC.md`](./SPEC.md).

---

## Features

- **Automatic detection** via `webRequest` of HLS manifests (`.m3u8`), DASH
  manifests (`.mpd`), and direct video files (`<video src>` media loads) — by URL
  and response `Content-Type`.
- **Classification** of HLS master/media playlists and DASH representations:
  quality variants, duration, encryption/DRM, and live-vs-VOD.
- **DASH download**: parse the MPD, fetch the chosen video representation + best
  audio representation, and **mux them** into one mp4 with ffmpeg (`-c copy`).
- **Direct files**: streamed to disk by the offscreen document and saved as they
  are (no ffmpeg); closing the panel doesn't stop them. The fetch carries the
  page `Referer` via a scoped `declarativeNetRequest` rule so that
  hotlink-protected CDNs don't return a 403 error page.
- **Side panel UI** (React): per-tab stream list, toolbar badge count, pause
  detection, clear the list (with undo), light and dark themes. Downloads are
  listed whichever tab is active, and survive closing the panel.
- **Dev mode** (the `<>` toggle in the header): per-detection debug block — manifest URL, captured
  headers, dedup id, variants, plus live **Probe** (HTTP status + content-type)
  and **View manifest** tools for diagnosing detection/preview issues.
- **Lazy thumbnails** captured to `<canvas>` and cached in `chrome.storage` —
  HLS via hls.js, DASH via manual MSE, direct files from a fetched blob
  (best-effort; falls back to a placeholder on CORS/codec failure).
- **Mini-player** preview on hover, click or keyboard, for HLS and direct files
  (single live instance at a time).
- **Download pipeline** running in an offscreen document:
  fetch segments (concurrent + retry) → AES-128 decrypt (if needed) → concat →
  ffmpeg.wasm remux (`-c copy`, no re-encode) → save via the service worker
  (`chrome.downloads` isn't available in offscreen documents).
- **AES-128** encrypted streams supported (decrypted in-JS via Web Crypto).
- **fMP4 / CMAF** segments supported (`#EXT-X-MAP` init segment).
- **Progress, retry/backoff, and cancel** per download.
- Live streams and DRM are **detected and clearly flagged as unsupported**.

### Scope

| In scope | Out of scope |
|---|---|
| Non-DRM HLS **VOD** (TS + fMP4, master + media, AES-128 incl. key rotation) | YouTube (DASH + signature cipher) |
| **DASH** (`.mpd`) static/VOD, `SegmentTemplate` numbering | DASH `SegmentBase`/`SegmentList`, live, multi-period |
| **Direct files** (`.mp4`/`.webm`/`.mov`/…) | DRM (Widevine, FairPlay, SAMPLE-AES, DASH ContentProtection) |
| Remux/mux to mp4 (no transcode) | Live streams, format conversion / re-encode |

---

## Architecture

Three MV3 execution contexts, each with one job:

```
┌────────────────────────┐  observe network  ┌───────────────────────────┐
│  Service Worker        │◄──────────────────│  Page traffic             │
│  (background)          │                   └───────────────────────────┘
│  • webRequest detect   │
│  • capture headers     │   storage.session (detections + job records)
│  • per-tab state+badge │─────────────────────────────────────────────┐
│  • dispatch jobs       │◄───────────────────────────────────────────┐│
│  • chrome.downloads    │       START_DOWNLOAD                       ││
└────────┬───────────────┘                                            ││
         │ OFFSCREEN_START (job spec)                                 ││
         ▼                                                            │▼
┌────────────────────────┐   JOB_PROGRESS    ┌────────────────────────┴──┐
│  Offscreen Document    │──────────────────▶│  Side Panel (React)       │
│  (download worker)     │  (also to the SW) │  • stream list            │
│  fetch → decrypt →     │                   │  • lazy cached thumbnails │
│  files on disk (OPFS)  │◄──────────────────│  • hover mini-player      │
│  → ffmpeg.wasm         │   CANCEL_DOWNLOAD │  • quality + progress     │
│  → SAVE_JOB_OUTPUT     │                   │                           │
└────────────────────────┘                   └───────────────────────────┘
```

**Why an offscreen document?** The MV3 service worker is killed after ~30s idle
and lacks a stable DOM/Worker environment — it cannot host a multi-minute
download + wasm job. The offscreen document is the canonical MV3 home for that
work. The SW only detects, stores, and routes. (One exception: `chrome.downloads`
isn't exposed to offscreen documents, so the offscreen doc hands its blob URL to
the SW, which performs the actual save.) Because the SW can be killed at any
moment — even mid-download — it keeps **no job state in memory**: the offscreen
document owns its job queue and closes itself when the queue is empty.

**How does the panel learn about detections?** Through storage, not messages.
The SW is the only writer of the per-tab list in `chrome.storage.session`; the
side panel and the toolbar badge both watch `storage.onChanged`. Download
progress reaches the panel the same way, through the job records the SW writes.

**Why ffmpeg.wasm (single-threaded)?** Multithreaded ffmpeg needs
`SharedArrayBuffer` → cross-origin isolation (COOP/COEP), which is painful for
extension pages. The MVP only **remuxes** (`-c copy`, no re-encode), so CPU is
light and the single-threaded core — which needs no `SharedArrayBuffer` — is
sufficient. The core is **bundled locally** under `public/ffmpeg-core/` because
MV3 CSP forbids loading wasm/JS from a remote CDN.

**Why decrypt AES-128 in JS instead of in ffmpeg?** Decrypting segments with Web
Crypto (AES-128-CBC) before handing plaintext to ffmpeg keeps the ffmpeg
invocation trivial (`-i input -c copy out.mp4`) and avoids wiring key files into
the wasm filesystem.

---

## Project layout

```
video-dl-extension/
├─ SPEC.md                    # scope, reliability, risks
├─ README.md
├─ CLAUDE.md                  # guidance for AI agents working in this repo
├─ package.json
├─ vite.config.ts             # crxjs + react; declares offscreen.html input
├─ tsconfig.json
├─ public/
│  ├─ icons/                  # extension icons
│  └─ ffmpeg-core/            # bundled single-thread ffmpeg.wasm core (local)
│     ├─ ffmpeg-core.js
│     └─ ffmpeg-core.wasm     # ~32 MB
├─ e2e/
│  └─ run.mjs                 # end-to-end test: real extension in headless Chrome
├─ test/
│  ├─ hls-test.html           # local page that plays public HLS test streams
│  └─ hls.min.js              # hls.js copied locally (no CDN)
└─ src/
   ├─ manifest.config.ts      # MV3 manifest (crxjs defineManifest)
   ├─ shared/
   │  ├─ types.ts             # Detection, DownloadJob (source union), JobProgress, JobRecord
   │  ├─ jobState.ts          # the panel's pure decisions about job records
   │  ├─ messages.ts          # typed runtime message channel (Message, send, onMessage)
   │  ├─ storage.ts           # chrome.storage keys shared between contexts
   │  ├─ jobFiles.ts          # a download job's files on disk (OPFS)
   │  ├─ request.ts           # re-request a page's media: cookies, auth, Referer rule
   │  ├─ m3u8.ts              # HLS manifest parser (master/media/keys/endlist)
   │  ├─ mpd.ts               # DASH MPD parser + segment-URL builder
   │  ├─ file.ts              # direct-file extension check
   │  └─ hash.ts              # stable id hash for manifest URLs
   ├─ background/
   │  ├─ index.ts             # SW entry: badge, tab clean-up, listeners, routing
   │  ├─ detect.ts            # webRequest: spot candidates + capture headers
   │  ├─ classify.ts          # candidate → Detection (fetch + parse + de-dup)
   │  ├─ store.ts             # per-tab detection list (storage.session), sole writer
   │  ├─ jobs.ts              # download job records (storage.session), sole writer
   │  └─ lifecycle.ts         # a job from start to release: rule, files, download
   ├─ offscreen/
   │  ├─ offscreen.html
   │  ├─ index.ts             # job queue: fetch (tracks → mux, or a direct file) → save
   │  ├─ fetcher.ts           # fetch with retry/backoff + byte ranges
   │  ├─ decrypt.ts           # AES-128-CBC (Web Crypto) + IV derivation
   │  ├─ ffmpeg.ts            # muxToMp4: one remux in a fresh worker
   │  └─ mux-worker.ts        # ffmpeg.wasm reading/writing the job's files
   ├─ testing/
   │  └─ fakeBrowser.ts       # in-memory chrome + OPFS, for unit tests only
   └─ sidepanel/
      ├─ index.html
      ├─ main.tsx
      ├─ App.tsx              # layout: header, Downloads section, Detected list
      ├─ useDetections.ts     # active tab + its live detection list
      ├─ useJobs.ts           # download jobs (stored records + the panel's own)
      ├─ StreamRow.tsx        # row: name, quality, download, progress, errors
      ├─ format.ts            # row text: durations, sizes, job status, error messages
      ├─ plan.ts              # saved file name + the job to send for a detection
      ├─ Thumb.tsx            # poster frame + preview on hover / click / keyboard
      ├─ HoverPreview.tsx     # the mini-player (hls.js / native)
      ├─ DebugPanel.tsx       # dev-mode inspector: probe + manifest viewer
      ├─ icons.tsx            # the panel's icon set
      ├─ fetch.ts             # fetchBlob (thumbnails) / probe, with the page's Referer
      ├─ thumbnail.ts         # poster frame: <video> → canvas → dataURL
      ├─ thumbnail-cache.ts   # bounded thumbnail cache (storage.local)
      └─ styles.css           # colour tokens (dark + light) and all panel styles
```

---

## Getting started

### Prerequisites
- Node.js ≥ 22.12 (developed on 24), pnpm ≥ 9 (developed on 11)
- Chrome ≥ 116 (for the offscreen + side panel APIs used)

### Install & build

```bash
pnpm install
pnpm build      # tsc --noEmit && vite build  →  dist/
```

Other scripts:

```bash
pnpm dev        # Vite dev build with HMR (overwrites dist/ — rebuild afterwards)
pnpm test run   # vitest unit tests, one pass (`pnpm test` watches)
pnpm e2e        # end-to-end test in headless Chrome (after `pnpm build`)
pnpm typecheck  # tsc --noEmit
pnpm serve:test # serve test/ at http://localhost:8080
```

### Load the extension in Chrome

1. `pnpm build`
2. Open `chrome://extensions`, enable **Developer mode** (top right).
3. **Load unpacked** → select the **`dist/`** folder.
4. Click the extension's toolbar icon to open the **side panel**.

### Try it on a real stream

1. `pnpm serve:test`
2. Open <http://localhost:8080/hls-test.html>.
3. Pick **“Mux — Tears of Steel”** and press **Load** (this fetches the
   `.m3u8`, triggering detection).
4. Open the side panel — the stream appears with a thumbnail. Hover it (or
   click / focus it) to preview.
5. Choose a quality and click **Download**. The file lands in your Downloads
   folder once the fetch → remux pipeline completes.

To test the AES-128 path, append your own encrypted VOD URL:
`http://localhost:8080/hls-test.html?url=https://…/encrypted.m3u8`.

---

## Testing

### Unit tests

Unit tests run on **vitest** (`pnpm test run`). Each `*.test.ts` sits beside its
module; `src/testing/fakeBrowser.ts` is the in-memory `chrome` + OPFS they share.

- **Parsers** (`m3u8.test.ts`, `mpd.test.ts`) — HLS master/media playlists,
  keys, byte ranges and VOD/live; DASH representations, segment URLs and the
  unsupported cases.
- **Decryption** (`decrypt.test.ts`) — AES-128-CBC and IV derivation.
- **Service worker** (`classify.test.ts`, `store.test.ts`, `jobs.test.ts`,
  `lifecycle.test.ts`) — detection and de-duplication, atomic storage writes,
  job records, and a job from start to release.
- **Requests** (`request.test.ts`, `fetcher.test.ts`, `sidepanel/fetch.test.ts`)
  — `Referer` rules, where `Authorization` is sent, byte ranges, byte caps and
  probing.
- **Side panel** (`jobState.test.ts`, `plan.test.ts`, `format.test.ts`,
  `thumbnail-cache.test.ts`) — job overlay, file names and jobs, row text,
  thumbnail eviction.

### End-to-end test

`pnpm build && pnpm e2e` loads `dist/` into headless Chrome, serves generated
fixtures from localhost, drives the real side panel (detect → thumbnail →
download), and checks every saved file's packet counts with ffprobe. It needs
Chrome (`CHROME_PATH` overrides the lookup) and `ffmpeg` + `ffprobe` on PATH.

| Case | What it covers |
|---|---|
| `hls-ts` | master playlist, TS segments |
| `hls-aes` | AES-128 with key rotation, explicit + sequence-number IVs |
| `hls-fmp4` | fMP4 with demuxed audio; renaming the file |
| `dash` | `SegmentTemplate` + `SegmentTimeline`, video + audio muxed |
| `file` | direct `.mp4` |
| `hotlink-hls`, `hotlink-file` | server answers 403 without the page's `Referer` |
| `file-panel-close` | a direct file lands although the panel is closed mid-download |
| `paused` | pausing detection survives a service-worker restart |
| `broken` | a segment 404s mid-job: the error sticks and the queued job still runs |
| `cancel-early` | cancelling before the offscreen document exists |
| `crash` | the offscreen document dies mid-job: the panel reports it, a retry works |
| `sw-stop` | the service worker is stopped mid-job: the job still ends right |
| `panel-close` | the panel goes away mid-thumbnail without leaving a `Referer` rule |
| `reopen` | the panel is reopened mid-job, on another page: the job is listed, can be cancelled, and ends right with the panel closed |
| `clear-undo` | "clear list" hides rows until its undo window closes: undo keeps them, expiry dismisses them, also with the panel closed or the service worker stopped in between |
| `rename-race` | a name is typed and Download pressed at once: the file and the job's record get the typed name |
| `group-pick` | X/Twitter loose renditions in one row: the quality that was started stays the one named when a higher one is listed |
| `big` (opt-in) | a 2.2 GB stream (`E2E_BIG_GB` to change): cancel mid-remux with a job queued behind it, then a full download with the service worker stopped half-way |

Cases also check that the offscreen document closed itself and that no
`Referer` rule or job file was left behind. The opt-in case is slow and needs
about 4× the stream's size in free disk:
`E2E_BIG=1 E2E_WORK=<dir on a real disk> pnpm e2e big`.

---

## Known limitations (accepted for MVP)

- **Disk space:** a download is staged on disk (the extension's private
  storage) before Chrome copies it into Downloads, so it needs about twice the
  video's size free. Memory stays small: Chrome peaked at 4.4 GiB in all
  for an 8.8 GB download, where holding it in memory had needed over 8 GiB.
- **MP4 index at the end:** the saved MP4 has its index (`moov`) after the
  media. Every player handles that for a local file; to stream it from a web
  server, run `ffmpeg -i in.mp4 -c copy -movflags +faststart out.mp4`.
- **Output location:** files save only to the browser Downloads folder (MV3
  sandbox).
- **Header expiry:** request headers captured at detection time may expire before
  download on token-protected CDNs; such downloads fail with an error.
- **`<all_urls>` + `declarativeNetRequest` permissions:** `<all_urls>` is needed
  to observe and fetch on arbitrary sites; `declarativeNetRequest` rewrites the
  `Referer` (a forbidden `fetch` header) on our own detection **and** download
  fetches so hotlink-protected CDNs don't return a 403. Both are review-sensitive
  for store submission.
- **ffmpeg load:** every remux loads the ~32 MB core into a fresh worker, as
  part of the “Converting to MP4” step.

---

## License

Not yet specified.
