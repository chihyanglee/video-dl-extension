# CLAUDE.md

Guidance for AI agents working in this repository.

## What this is

A Chrome **Manifest V3** extension that detects non-DRM **HLS** and **DASH**
streams plus **direct video files**, previews them in a side panel, and downloads
them: a selected HLS/DASH quality as `.mp4` using **ffmpeg.wasm**, a direct file
as it is. Pure extension, **no native companion app** (the Video DownloadHelper
v10 model). `SPEC.md` is the source of truth for scope, reliability and risks;
build and usage: `README.md`.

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
  `shared/mpd.ts`), AES (`offscreen/decrypt.ts`), `offscreen/fetcher.ts`,
  `background/classify.ts`, `background/store.ts`, `background/jobs.ts`,
  `background/lifecycle.ts`,
  `shared/jobState.ts`, `shared/request.ts`, `sidepanel/fetch.ts`, `sidepanel/format.ts`,
  `sidepanel/plan.ts`, and the thumbnail cache. Add a `*.test.ts` beside the
  module. Prefer a unit test for any change to parsing or crypto.
  `testing/fakeBrowser.ts` is the one in-memory `chrome` + OPFS for tests;
  extend it rather than hand-writing mocks.
- **End-to-end (`e2e/run.mjs`)** loads `dist/` into headless Chrome, serves
  generated fixtures from localhost, clicks through the real side panel, and
  checks each saved file with ffprobe. Run it for anything that touches
  detection, messaging, storage, the download pipeline, or the panel. Cases:
  `hls-ts`, `hls-aes` (rotating keys), `hls-fmp4` (demuxed audio + rename),
  `dash`, `file`, `hotlink-hls` / `hotlink-file` (403 without the page's
  Referer), `file-panel-close` (a direct file lands although the panel is
  closed mid-download), `paused` (pause survives a service-worker restart),
  `broken` (a segment 404s mid-job, with a job queued behind), `cancel-early`
  (cancel before the offscreen document exists), `crash` (the offscreen document
  dies mid-job), `sw-stop` (the service worker is stopped mid-job), `panel-close`
  (the panel goes away mid-thumbnail), `reopen` (the panel is reopened mid-job,
  on another page: the job is listed, cancellable, and ends right with the panel
  closed), `clear-undo` ("clear list" hides rows until its undo window closes,
  also with the panel closed or the service worker stopped inside it),
  `rename-race` (a name is typed and Download pressed before the rename is
  stored), `group-pick` (X/Twitter loose renditions: the quality that was
  started stays the one named when the list is re-sorted).
  Cases check that the offscreen document closed and that no Referer rule or job
  file is left behind. It needs Chrome and `ffmpeg` + `ffprobe` on PATH.
  Puppeteer starts every new target paused and sometimes never lets a restarted
  service worker go; the harness does it itself (`release`), or a job's record
  would now and then stop changing.
- A fix for a race or lifecycle bug gets an E2E case that fails without it (the
  `/slow/` fixture route holds segments back so a test can act mid-job).
- `E2E_BIG=1 E2E_WORK=<dir on a real disk> pnpm e2e big` adds a 2.2 GB stream
  (`E2E_BIG_GB=9` for a bigger one): cancel mid-remux with a job queued behind
  it, then a full download with the service worker stopped half-way. Slow, and
  needs about 4× the stream's size in free disk; run it when you touch
  `offscreen/`, `shared/jobFiles.ts`, or the job queue. `E2E_KEEP=1` keeps the
  work dir, and the next run with the same `E2E_WORK` reuses its fixtures.

## Architecture

Three extension contexts, one job each, sharing code only through `src/shared/`.

**`src/background/` — service worker.** Chrome kills it after ~30 s idle, even
mid-download, so it holds **no state in memory** and does no heavy work.
- `detect.ts` — `webRequest` listeners: spot candidate media requests, capture
  the page's request headers.
- `classify.ts` — candidate → `Detection`: re-fetch + parse the manifest, decide
  `supported`, de-duplicate. One `classify*` function per kind.
- `store.ts` — the per-tab `Detection[]` in `chrome.storage.session`. The only
  writer; every write is one atomic `mutateDetections`. Also "clear list" with
  undo: cleared rows stay stored, marked `clearedAt`, and are removed when the
  undo window closes. The wait is a timer, so it is taken up again from the
  marks at worker start (`resumeClears`).
- `jobs.ts` — download job records (`JobRecord`) in `chrome.storage.session`.
  The only writer; every write is one atomic `mutateJob`. Also the rules on a
  record: the first end wins, and which jobs are dead without an offscreen
  document.
- `lifecycle.ts` — a job from start to release: the offscreen document, the
  job's Referer rule, its files, the download link, the dead-job check.
- `index.ts` — badge, tab cleanup, listeners, message routing.

**`src/offscreen/` — offscreen document.** Runs every download job (it
survives long work and has Workers). Created by the service worker for a job;
closes itself when its queue is empty.
- `index.ts` — job queue + pipeline: fetch tracks into files (`fetchToFile`) →
  `muxToMp4` → save. A direct file is streamed into one file (`fetchDirect`) and
  saved as is.
- `fetcher.ts` — `fetchBytes` (retries, byte ranges).
- `decrypt.ts` — AES-128-CBC and IV derivation.
- `ffmpeg.ts` — `muxToMp4(dir, inputs, output, signal)`: one remux in a fresh
  `mux-worker.ts`, which runs ffmpeg.wasm on the job's files directly.

**`src/sidepanel/` — React UI.**
- `App.tsx` — layout: header buttons, Downloads section, Detected list. "Clear
  list" and its undo only ask the service worker; a row marked `clearedAt` is
  left out (`isListed`), here and in the badge.
- `useDetections.ts` — active tab + its live detection list, under the names
  typed in this panel that the store doesn't show yet (`useTypedNames`).
- `useJobs.ts` — download jobs: the stored records overlaid with the panel's
  own entries; start / cancel / clear; asks the service worker to check on jobs
  when the offscreen document is gone.
- `plan.ts` — what a download is called (base name + extension) and the
  `DownloadJob` for a detection and variant. The row and `useJobs.start` share
  it, so the row shows exactly the name that gets saved. A typed name counts
  at once (`named`), before its rename is back from the service worker. Also
  what a row remembers a chosen quality by (`variantKey`: never its place in
  the list, which is re-sorted as renditions are detected).
- `StreamRow.tsx` — one row; its text comes from `format.ts` (durations,
  sizes, job status, error messages). `Thumb.tsx` — poster frame + preview
  (hover, click or keyboard); `HoverPreview.tsx` — the mini-player.
  `DebugPanel.tsx` — dev-mode inspector. `icons.tsx` — the icon set.
- `styles.css` — colour tokens (dark + light) and every panel style.
- `fetch.ts` — `fetchBlob` (the start of a file, for thumbnails) / `probe`.
  `thumbnail.ts` + `thumbnail-cache.ts` — poster frames, cached in
  `storage.local`.

**`src/shared/`** — `types.ts` (`Detection`, `DownloadJob`, `JobProgress`,
`JobRecord`), `jobState.ts` (the panel's pure decisions about job records),
`messages.ts` (the `Message` union, `send`, `onMessage`), `storage.ts` (shared
storage keys), `jobFiles.ts` (a job's files on disk), `request.ts` (how a page's
media is re-requested: cookies, `Authorization`, Referer rules), `m3u8.ts`,
`mpd.ts`, `file.ts`, `hash.ts`.

### How data moves

**Detections travel through storage, not messages.** `detect.ts` → `classify.ts`
→ `store.ts` writes `detections:<tabId>` in `chrome.storage.session`. The side
panel (`useDetections`) and the toolbar badge both watch `storage.onChanged` for
that key. Writing the list *is* the notification; there is nothing to broadcast.

**A download:**
1. Panel `useJobs.start` sends `START_DOWNLOAD` with a `DownloadJob` and the
   `Detection` snapshot, and shows its own `preparing` entry until the record
   appears.
2. Service worker (`lifecycle.startJob`) writes `job:<detectionId>`
   (`preparing`, later `queued` or `error`), installs the job's Referer rule,
   creates the offscreen document if needed, and resends `OFFSCREEN_START` until
   it is acked.
3. Offscreen document queues the job (one at a time) and broadcasts
   `JOB_PROGRESS`. The service worker writes it into the record (the first
   terminal phase wins; unchanged phase + percent + bytes is not written) and, on
   a terminal phase, removes the Referer rule. The panel shows the record, not
   the message, so a reopened panel sees running and finished jobs alike.
   `CLEAR_JOBS` removes finished records.
4. The tracks and the output are files in `jobs/<jobId>/` on disk (OPFS,
   `shared/jobFiles.ts`); a direct file is one `file.<ext>` there, with no
   ffmpeg, and its whole download is the `saving` phase. Offscreen sends
   `SAVE_JOB_OUTPUT` with a blob URL of the output; the service worker calls
   `chrome.downloads` (offscreen documents don't have it) and deletes the job's
   files when that download ends. It also deletes them on a failed/cancelled
   job's terminal `JOB_PROGRESS`, and all of them at browser startup and on
   extension install/update.
5. Cancel goes panel → offscreen directly (`CANCEL_DOWNLOAD`). The panel
   repeats it when the job next shows signs of life (a `JOB_PROGRESS` or a
   record change), because a cancel sent before the offscreen document exists
   reaches nobody.

Nothing reports the end of a job whose offscreen document died (out of memory),
so the panel checks for the document after a quiet spell and, finding none, sends
`CHECK_JOBS` (`useJobs`). The service worker looks again and fails the dead jobs,
releasing them like any failed job (`lifecycle.checkJobs`; a `preparing` record
gets 20 s first).

**Messages.** `runtime.sendMessage` broadcasts to every context but the sender,
so nothing is relayed. An `onMessage` handler must return `undefined` for a
message its context doesn't own — returning a reply answers in place of the
real owner.

## Rules that keep it working

- **The service worker is stateless.** Derive what you need from the event
  (e.g. `jobRuleId(jobId)`) or keep it in `chrome.storage` / the offscreen
  document. A module-level variable there is lost at the next idle timeout.
- **`store.ts` is the only writer of detections, `jobs.ts` of job records**,
  and decisions happen inside the `mutateDetections` / `mutateJob` callback,
  never on something read earlier (stale reads dropped renditions before).
- **Media bytes go to disk, never into memory as a whole.** Downloads can be
  bigger than the memory Chrome gives a page (8.7 GB failed with "RangeError:
  Array buffer allocation failed"). Segments are appended to OPFS files as they
  arrive; ffmpeg reads those files and writes its output to OPFS itself; Chrome
  copies the output into Downloads. Everything that was tried in memory failed
  past some size:
  - one `Worker.postMessage` per ffmpeg read/write: rejects any ArrayBuffer over
    `0x7fe00000` bytes ("ArrayBuffer/ArrayBufferView size exceeds the
    supported range");
  - a Blob per segment: past ~2 GiB, Chrome 159 returns unreadable Blobs
    (`NotReadableError`) on about 7 runs in 8;
  - all segments as byte arrays: peak memory over twice the video's size.
  Verify changes here with the `big` E2E case, and run it more than once.
- **Re-requesting a page's media has one implementation: `shared/request.ts`.**
  Policy, for every request (detection, jobs, thumbnails, preview, probe):
  cookies (`credentials: 'include'`); the captured `Authorization` wherever a
  header can be set (not on a `<video>`), and only to the origin the page sent
  it to (`authorizationOrigin`, recorded at capture): segments and keys on
  another host never get the page's token; `Referer` = the captured one, else
  the page (`refererFor`). A caller says only whose media (`PageAccess`: a
  detection, a candidate, a job's headers) and, for a rule, the `Scope`: `'url'`
  for one request, `'host'` for a player or a job. Use `pageFetch`,
  `hlsXhrSetup`, `withRefererRule` / `addRefererRule` + `removeRefererRule`.
  A job has no `pageUrl`, so `sidepanel/plan.ts` puts the effective Referer in
  its headers.
  Why a rule: `fetch` drops `Referer`, and hotlink-protected CDNs (e.g. phncdn)
  403 without it, so it is rewritten with a `declarativeNetRequest` session
  rule, limited to the extension's own requests (`initiatorDomains`). Session
  rules are shared by all contexts and outlive the service worker, hence random
  ids. Offscreen documents **can't** call `declarativeNetRequest`: the service
  worker owns a job's rule, with an id derived from the job id. Known limit: a
  job's rule covers the manifest's (or direct file's) host only, so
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
- **ffmpeg core must be the ESM build.** `mux-worker.ts` is a *module* worker,
  where `importScripts` is unavailable, so it loads the core with
  `import(coreURL).default`. The UMD core has no default export — ship
  `@ffmpeg/core` `dist/esm/ffmpeg-core.js`. (We use the core directly; the
  `@ffmpeg/ffmpeg` wrapper has no way to write to a file on disk.)
- **ffmpeg's output is an Emscripten device** backed by an OPFS
  `FileSystemSyncAccessHandle` — a synchronous API that only a dedicated worker
  can open. Because the device node already exists, ffmpeg needs `-y`.
- **A running ffmpeg can only be stopped by terminating its worker**
  (`muxToMp4` does this on abort; every remux gets a fresh worker).
- **`chrome.downloads` is unavailable in offscreen documents** — hence
  `SAVE_JOB_OUTPUT`.
- **No declarativeNetRequest rule applies to the download manager's requests**,
  and `chrome.downloads.download({ headers })` refuses `Referer` ("Unsafe
  request header name"). So a hotlink-protected file can't be handed to
  `chrome.downloads` by URL; we fetch it ourselves and hand over a blob: URL.
- **A download from a Blob with no MIME type is renamed `.txt`.** An OPFS
  `File` gets its type from its name: give job files a real extension.
- **Offscreen document isn't manifest-discoverable.** It's created at runtime, so
  it's declared as an explicit build input in `vite.config.ts`
  (`build.rolldownOptions.input.offscreen` — Vite 8 bundles with Rolldown). If
  you rename/move `offscreen.html`, update both that input
  and `OFFSCREEN_PATH` in `src/background/lifecycle.ts`.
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

### Side panel UI

- **Colours come from the tokens** at the top of `styles.css` (a dark and a
  light set), never a raw value in a rule or in TSX. A new colour is a new
  token in both sets, with its contrast checked (text 4.5:1; control edges and
  focus rings 3:1).
- **Icons come from `icons.tsx`** (`<Icon name=…>`), not emoji or glyph
  characters, which render differently per OS. An icon-only button needs an
  `aria-label`.
- Buttons are at least 24×24 px; no text under 11px.
- **`e2e/run.mjs` finds things by these selectors** — keep them when reshaping
  a row. In the harness they are all in one block (`row()`, `inRow()` and the
  panel actions after them), so a change to one is made there: `.row`;
  `input.name` (its `title` ends with the manifest URL); `.phase[data-phase]`
  (the raw `JobPhase`, present only while a job runs; its text ends with
  ` · <quality>` when the row knows which is downloading);
  `select[aria-label="Quality"]` (the selected option's text); `.saved`; `.err`;
  `button.dl` (the first one starts the download); `.progress button` (cancel,
  one click); `.thumb img`; `.link-btn` (only "Clear finished": the harness
  clicks every one); `header .banner button` (Undo); and the `aria-label`s
  "Pause detection", "Resume detection" and "Clear detected list".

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
