# CLAUDE.md

Guidance for AI agents working in this repository.

## What this is

A Chrome **Manifest V3** extension that detects non-DRM **HLS** and **DASH**
streams plus **direct video files**, previews them in a side panel, and downloads
a selected quality as `.mp4` using **ffmpeg.wasm** — pure extension, **no native
companion app** (the Video DownloadHelper v10 model). Authoritative design +
decision log: `SPEC.md` (§1b is the current phase-2 scope). Status, build, and
usage: `README.md`.

## Commands

```bash
pnpm install
pnpm build        # tsc --noEmit && vite build  →  dist/   (run this to verify a change compiles)
pnpm typecheck    # tsc --noEmit only
pnpm test run     # vitest, one pass (plain `pnpm test` watches and never exits)
pnpm e2e          # the built extension in headless Chrome — run `pnpm build` first
pnpm dev          # Vite HMR. Overwrites dist/ with a dev-server build: rebuild before `pnpm e2e`
pnpm serve:test   # serve test/ at http://localhost:8080 (hls-test.html)
```

Needs Node ≥ 22.12 (vitest 5). Load `dist/` as an unpacked extension at
`chrome://extensions` (Developer mode).

### Verifying a change

- **Unit tests (vitest)** cover the pure modules: the parsers (`shared/m3u8.ts`,
  `shared/mpd.ts`), AES (`offscreen/decrypt.ts`), `offscreen/fetcher.ts`
  (`mapPool`), `background/store.ts`, `sidepanel/fetch.ts`, and the thumbnail
  cache. Add a `*.test.ts` beside the module. Prefer a unit test for any change
  to parsing or crypto.
- **End-to-end (`e2e/run.mjs`)** loads `dist/` into headless Chrome, serves
  generated fixtures from localhost, clicks through the real side panel, and
  checks each saved file with ffprobe. Run it for anything that touches
  detection, messaging, storage, the download pipeline, or the panel. Cases:
  `hls-ts`, `hls-aes` (rotating keys), `hls-fmp4` (demuxed audio + rename),
  `dash`, `file`, `hotlink-hls` / `hotlink-file` (403 without the page's
  Referer), `paused` (pause survives a service-worker restart), `broken` (a
  segment 404s mid-job, with a job queued behind), `cancel-early` (cancel before
  the offscreen document exists), `crash` (the offscreen document dies mid-job),
  `panel-close` (the panel goes away mid-thumbnail). Cases check that the
  offscreen document closed and that no Referer rule is left behind. It needs
  Chrome and `ffmpeg` + `ffprobe` on PATH.
- A fix for a race or lifecycle bug gets an E2E case that fails without it (the
  `/slow/` fixture route holds segments back so a test can act mid-job).
- `E2E_BIG=1 E2E_WORK=<dir on a real disk> pnpm e2e big` adds a 2.2 GB stream:
  cancel mid-remux with a job queued behind it, then a full download with the
  service worker stopped half-way. Slow and needs ~8 GB of disk; run it when you
  touch `offscreen/ffmpeg.ts`, the job queue, or memory handling.

## Architecture

Three extension contexts, one job each, sharing code only through `src/shared/`.

**`src/background/` — service worker.** Chrome kills it after ~30 s idle, even
mid-download, so it holds **no state in memory** and does no heavy work.
- `detect.ts` — `webRequest` listeners: spot candidate media requests, capture
  the page's request headers.
- `classify.ts` — candidate → `Detection`: re-fetch + parse the manifest, decide
  `supported`, de-duplicate. One `classify*` function per kind.
- `store.ts` — the per-tab `Detection[]` in `chrome.storage.session`. The only
  writer; every write is one atomic `mutateDetections`.
- `index.ts` — badge, tab cleanup, message routing, starting jobs, saving files.

**`src/offscreen/` — offscreen document.** Runs HLS/DASH download jobs (it
survives long work and has Workers). Created by the service worker for a job;
closes itself when its queue is empty.
- `index.ts` — job queue + pipeline: fetch tracks → `muxToMp4` → save.
- `fetcher.ts` — `fetchBytes` (retries) and `mapPool` (bounded concurrency).
- `decrypt.ts` — AES-128-CBC and IV derivation.
- `ffmpeg.ts` — ffmpeg.wasm: `muxToMp4(inputs, signal)`.

**`src/sidepanel/` — React UI.**
- `App.tsx` — layout: header buttons, Downloads section, Detected list.
- `useDetections.ts` — active tab + its live detection list.
- `useJobs.ts` — download jobs: start / cancel / clear; runs direct-file
  downloads itself; fails jobs whose offscreen document died.
- `StreamRow.tsx` — one row. `HoverPreview.tsx` — hover mini-player.
  `DebugPanel.tsx` — dev-mode inspector.
- `fetch.ts` — `fetchBlob` / `probe`. `thumbnail.ts` + `thumbnail-cache.ts` —
  poster frames, cached in `storage.local`.

**`src/shared/`** — `types.ts` (`Detection`, `DownloadJob`, `JobProgress`),
`messages.ts` (the `Message` union, `send`, `onMessage`), `storage.ts` (shared
storage keys), `request.ts` (Referer rules, `authHeaders`), `m3u8.ts`, `mpd.ts`,
`file.ts`, `hash.ts`.

### How data moves

**Detections travel through storage, not messages.** `detect.ts` → `classify.ts`
→ `store.ts` writes `detections:<tabId>` in `chrome.storage.session`. The side
panel (`useDetections`) and the toolbar badge both watch `storage.onChanged` for
that key. Writing the list *is* the notification; there is nothing to broadcast.

**A download (HLS/DASH):**
1. Panel `useJobs.start` sends `START_DOWNLOAD` with a `DownloadJob`.
2. Service worker `startJob` installs the job's Referer rule, creates the
   offscreen document if needed, and resends `OFFSCREEN_START` until it is acked.
3. Offscreen document queues the job (one at a time) and broadcasts
   `JOB_PROGRESS`. The panel shows it; the service worker acts only on a
   terminal phase, removing the Referer rule.
4. Offscreen sends `OFFSCREEN_SAVE` with a blob URL; the service worker calls
   `chrome.downloads` (offscreen documents don't have it).
5. Cancel goes panel → offscreen directly (`CANCEL_DOWNLOAD`). The panel
   repeats it when the job next shows signs of life, because a cancel sent
   before the offscreen document exists reaches nobody.

Nothing reports the end of a job whose offscreen document died (out of memory),
so the panel checks for the document after a quiet spell and fails the job
itself (`useJobs`).

**A direct file** never becomes a `DownloadJob`: `useJobs` fetches it in the
panel (`fetchBlob`, with a Referer rule) and saves the Blob.

**Messages.** `runtime.sendMessage` broadcasts to every context but the sender,
so nothing is relayed. An `onMessage` handler must return `undefined` for a
message its context doesn't own — returning a reply answers in place of the
real owner.

## Rules that keep it working

- **The service worker is stateless.** Derive what you need from the event
  (e.g. `jobRuleId(jobId)`) or keep it in `chrome.storage` / the offscreen
  document. A module-level variable there is lost at the next idle timeout.
- **`store.ts` is the only writer of detections**, and decisions happen inside
  the `mutateDetections` callback, never on a list read earlier (stale reads
  dropped renditions before).
- **One Blob at the end, not a Blob per segment.** Fetched parts stay
  `Uint8Array`s and become a single `Blob` when the track is complete
  (`fetchParts`, `fetchBlob`). Turning each part into a Blob as it arrives looks
  like a free memory win and is not: past ~2 GiB, Chrome 159 returns unreadable
  Blobs (`NotReadableError`) on most runs. Check any change here with the `big`
  E2E case, several times — it failed about 7 runs in 8, not every time.
- **`Worker.postMessage` caps an ArrayBuffer at `0x7fe00000` bytes (~2 GiB)**
  ("ArrayBuffer/ArrayBufferView size exceeds the supported range"). ffmpeg.wasm's
  `writeFile`/`readFile` each go through one, so `muxToMp4` mounts inputs as
  Blobs on WORKERFS and, for ≥ 1.5 GiB inputs, reads the output back in
  fragmented-MP4 pieces. Don't reintroduce a single big buffer there.
- **Referer rules have one implementation: `shared/request.ts`.** `fetch` drops
  `Referer` (and `Cookie` / `User-Agent` / `Origin`), and hotlink-protected CDNs
  (e.g. phncdn) 403 without it — which breaks detection, thumbnails, preview and
  download alike. So it is rewritten with a `declarativeNetRequest` session
  rule, limited to the extension's own requests (`initiatorDomains`). Session
  rules are shared by all contexts and outlive the service worker, hence random
  ids. Offscreen documents **can't** call `declarativeNetRequest`: the service
  worker owns a job's rule, with an id derived from the job id. Cookies ride on
  `credentials: 'include'`; `Authorization` is allowed and comes from
  `authHeaders`. Known limit: a job's rule covers the manifest's host only, so
  hotlink-protected segments served from a different host still 403.
- **Live and DRM streams are listed but never downloaded** (`supported: false`
  with an `unsupportedReason`). Keep that.

## Hard MV3 constraints (don't relearn these the hard way)

- **No remote code.** CSP forbids loading JS/wasm from a CDN. ffmpeg core lives in
  `public/ffmpeg-core/` and is loaded via `chrome.runtime.getURL`, **not** a blob
  URL or CDN. `content_security_policy.extension_pages` includes
  `'wasm-unsafe-eval'`.
- **Single-threaded ffmpeg core** — avoids `SharedArrayBuffer` / COOP-COEP. Fine
  because we only remux (`-c copy`). If you ever add re-encoding you must revisit
  threading + cross-origin isolation.
- **ffmpeg core must be the ESM build.** Vite bundles `@ffmpeg/ffmpeg`'s worker as
  a *module* worker, where `importScripts` is unavailable; it falls back to
  `import(coreURL).default`. The UMD core has no default export and fails with
  "failed to import ffmpeg-core.js" — ship `@ffmpeg/core` `dist/esm/ffmpeg-core.js`
  (see the note in `src/offscreen/ffmpeg.ts`).
- **A running ffmpeg can only be stopped by terminating its worker**
  (`muxToMp4` does this on abort; the next job loads a fresh one).
- **`chrome.downloads` is unavailable in offscreen documents** — hence
  `OFFSCREEN_SAVE`.
- **Offscreen document isn't manifest-discoverable.** It's created at runtime, so
  it's declared as an explicit build input in `vite.config.ts`
  (`build.rolldownOptions.input.offscreen` — Vite 8 bundles with Rolldown). If
  you rename/move `offscreen.html`, update both that input
  and `OFFSCREEN_PATH` in `src/background/index.ts`.
- **`webRequest` is observational only** in MV3 (no blocking). Detection uses
  `onBeforeSendHeaders` (capture) + `onHeadersReceived` (classify). Skip requests
  whose `initiator` is `chrome-extension://` to avoid detecting our own fetches.
- **Chrome won't load a `<video>` in a hidden tab.** The real side panel is
  visible; the E2E harness has to fake it (`emulateFocusedPage`).

## Where to make a change

- **New runtime message** — add it to the `Message` union in
  `src/shared/messages.ts`, handle it in the owning context's `onMessage`.
- **New field on a detection** — `shared/types.ts`, set it in `classify.ts`
  (`newDetection`), render it in `StreamRow.tsx`.
- **New source kind or manifest feature** — update `SPEC.md` first. Then: parser
  + tests in `shared/`, a `classify*` function, a `JobSource` member and a
  `*Inputs` function in `offscreen/index.ts`, a thumbnail strategy in
  `thumbnail.ts`, and a fixture + case in `e2e/run.mjs`.
- **New E2E case** — generate the fixture in `makeFixtures`, add an entry to
  `CASES`.

## Conventions

- **TypeScript strict**, ES modules, `.ts`/`.tsx`. `tsc --noEmit` must pass.
- Keep the three contexts decoupled; share only through `src/shared/`.
- Match the existing terse-comment style: explain *why*, not *what*. Comment the
  MV3 gotchas inline where they bite.

## Scope discipline

In: non-DRM HLS **VOD** (TS + fMP4, master/media, AES-128 incl. key rotation);
**DASH** static/VOD with `SegmentTemplate` numbering (video + best-audio muxed);
**direct files**. Out: YouTube, DASH `SegmentBase`/`SegmentList`/live/
multi-period, DRM (Widevine/FairPlay/SAMPLE-AES/DASH `ContentProtection`), live
HLS, re-encoding/format conversion. Unsupported streams are detected and flagged
`supported: false` — don't download them.

DASH has no hover preview (no dash.js) but does get a still thumbnail via manual
MSE (`dashThumbnail` in `thumbnail.ts`; best-effort, falls back to the
placeholder on CORS/codec failure).

Before expanding scope (e.g. DASH `SegmentBase`, dash.js preview, or a native
helper), update `SPEC.md` first — it's the source of truth for what this project
deliberately does and doesn't do.
