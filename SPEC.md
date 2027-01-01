# Video DL Extension — Spec

The source of truth for what the extension does and deliberately doesn't do, how
it behaves when things fail, and its known limits. Architecture and the rules
for changing the code: [`CLAUDE.md`](./CLAUDE.md). Build, usage and the file
tree: [`README.md`](./README.md). Types: `src/shared/types.ts`.

---

## 1. Goal & Non-Goals

A Chrome (MV3) extension that detects video on any page (non-DRM HLS and DASH
streams, and direct video files), lists it in a side panel where the user picks
a quality, and saves it to the Downloads folder as a playable file. HLS and DASH
are remuxed to `.mp4` with ffmpeg.wasm, in the browser.

Non-goals:
- **No native companion app.** Output goes to the Downloads folder only.
- **No YouTube** (a signature-cipher arms race, and against its ToS).
- **No DRM.**
- **No live streams.**
- **No re-encoding or format conversion.** Remux only (`-c copy`).
- **No reassembly of MSE or `blob:` video** other than through HLS or DASH
  manifests.

---

## 2. Scope

A stream that is found but can't be downloaded is listed with the reason and no
download button, never partly downloaded (one gap: §5).

### HLS
- **VOD only**: a media playlist without `#EXT-X-ENDLIST` is live.
- Master and media playlists; MPEG-TS and fMP4/CMAF segments (`#EXT-X-MAP`,
  `#EXT-X-BYTERANGE`).
- **AES-128**, including key rotation. Any other encryption method is DRM.
- **Demuxed audio** (`#EXT-X-MEDIA:TYPE=AUDIO`): the variant's audio group, its
  `DEFAULT=YES` rendition if it has one, is muxed into the video. A playlist
  recognised as audio-only (`/aud/` or `/mp4a/` in its URL) gets no row of its
  own.
- **One video, one row.** The playlists of a listed master get no rows of their
  own; rows they got before the master was seen are folded into its row, which
  keeps a name the user gave one of them. X/Twitter pages often request
  renditions without the master, so all playlists sharing an
  `amplify_video/<id>` or `tweet_video/<id>` form one row: the video renditions
  are its qualities, and the audio rendition, once the page has requested it, is
  muxed in. Before a video rendition is seen the row can't be downloaded, and
  says so. A master, when seen, replaces them; the row keeps its name and its
  place in the list.

### DASH (`.mpd`)
- **Static, single-period** MPDs with `SegmentTemplate` addressing: `$Number$`
  with `SegmentTimeline` or `@duration`, or `$Time$` with `SegmentTimeline`.
- The chosen video representation is muxed with the highest-bandwidth audio one.
- Unsupported and flagged: live (`type="dynamic"`), multi-period,
  `ContentProtection` (DRM), and video addressed by `SegmentBase` or
  `SegmentList`.
- A still thumbnail, best effort, but no hover preview.

### Direct files (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.ogg`)
- Detected from a `<video>` / `<audio>` element's own load (request type
  `media`) with one of these extensions or a video `Content-Type`. The request
  type is what keeps HLS/DASH segments, which players fetch by script, out of
  the list; segment extensions (`.ts`, `.m4s`, …) are skipped too.
- Saved as they are, with no ffmpeg.

### The list
Removing a row, or clearing the list, never touches saved files. A removed video
is listed again only if the page requests it again.

Clearing the list can be undone for 5 seconds. Until then the cleared rows are
kept, out of the list and out of the badge's count; after that the service
worker removes them, whether or not the panel is still open.

### Requesting a page's media
Every request the extension makes for a page's media (detection, download,
thumbnail, preview) is made the way the page made it (`src/shared/request.ts`):
- the browser's **cookies**;
- the page's captured **`Authorization`**, only to the origin the page sent it
  to, so a CDN that serves segments or keys is never handed the page's token (a
  direct file's preview is a `<video>`, which can't send it);
- **`Referer`**: the captured one, else the page URL. `fetch` can't set it, so a
  `declarativeNetRequest` session rule does, limited to the extension's own
  requests;
- `Origin` and `User-Agent` are not replayed.

### Permissions

| Permission | Why |
|---|---|
| `<all_urls>` (host) | observe and fetch media on any site |
| `webRequest` | detect media requests (observe only) |
| `declarativeNetRequest` | set `Referer` on the extension's own requests |
| `tabs` | page title (the default file name); clear a tab's list on navigation |
| `storage` | detections, download records, thumbnails, settings |
| `downloads` | save the file; "Show in folder" |
| `offscreen` | the document that runs downloads |
| `sidePanel` | the UI |

---

## 3. Reliability

- **Downloads don't depend on the panel or the service worker.** Every download
  runs in the offscreen document and continues when the panel is closed, the tab
  moves on, or the service worker is stopped. A reopened panel lists running and
  finished downloads, until the browser or the extension restarts.
- **One download at a time**; later ones wait in a queue.
- **Fetching** (HLS and DASH): 6 segments in parallel; playlists, keys and
  segments get 3 attempts each, with exponential backoff from 250 ms. A direct
  file is one request with no retry.
- **Failure** of any part fails the whole job, stops its other fetches and shows
  the error with a Retry button. Queued jobs still run. Retry starts over; there
  is no resume.
- **Cancel** stops a job's fetches and its remux (by terminating the ffmpeg
  worker). A queued job reports "cancelled" when its turn comes. A cancel that
  arrives after the remux, or after a direct file is fully fetched, is too late:
  the file is saved.
- **The offscreen document can die** (e.g. out of memory), and then nothing
  reports the job's end. An open side panel notices the silence and has the
  service worker check: jobs with no document are marked failed. A job still
  starting gets 20 s first.
- **Large files.** No step holds the whole video in memory: segments are written
  to disk as they arrive, and ffmpeg reads and writes files there. The limit is
  disk, not memory. At its peak an HLS or DASH download holds the video about
  three times over: the fetched tracks and the remuxed file in the extension's
  storage (counted against its quota), and Chrome's copy in Downloads. A direct
  file is held twice.
- **Clean-up.** A job's temporary files are deleted when it fails or is
  cancelled, or when Chrome finishes copying the output into Downloads. Whatever
  is left is deleted at browser startup and on extension install or update.

---

## 4. File Naming
- Base name: the user's rename, else the page title. Each run of illegal
  characters (`\ / : * ? " < > |`) becomes `_`, whitespace is collapsed and
  trimmed, and the result is cut at 120 characters. If that leaves nothing: the
  hostname of the stream or file URL, or `video` if it has none.
- Extension: a direct file keeps its own (`.mp4` if its URL has none); HLS and
  DASH are `.mp4`.
- The row shows exactly the name that will be saved: a name counts from the
  moment it is typed, also for a download started right after.
- Name collisions are left to Chrome, which adds a number.

---

## 5. Risks & Known Limits
- **A DASH stream can be saved without sound**: if the video uses
  `SegmentTemplate` but the audio uses `SegmentBase` or `SegmentList`, it is
  listed as supported and only the video is downloaded.
- **"Saved" means handed to Chrome.** If Chrome's copy into Downloads then fails
  (e.g. the disk fills), the row still says Saved.
- **Hotlink protection on a second host**: a download's `Referer` rule covers
  only the manifest's (or file's) host, so protected segments served from
  another host answer 403.
- **Expiring tokens**: captured headers and segment URLs can go stale between
  detection and download. The download fails with the server's status.
- **Stalled servers**: the extension sets no timeout on a download's requests; a
  server that stops answering can leave a job waiting until it is cancelled.
- **MP4 index at the end**: a remuxed file has its index (`moov`) after the
  media. Local players handle it; streaming it from a web server needs an
  `ffmpeg -movflags +faststart` pass.
- **Store review**: `<all_urls>` and `declarativeNetRequest` are
  review-sensitive; §2 gives the reason for each.
