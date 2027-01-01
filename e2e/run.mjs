// End-to-end test. Loads dist/ into headless Chrome, serves generated HLS /
// DASH / direct-file fixtures from localhost, drives the real side panel UI to
// download each one, and checks the saved file with ffprobe.
//
//   pnpm build && pnpm e2e          # all cases but `big`
//   pnpm e2e hls-aes dash           # only these cases
//   E2E_BIG=1 pnpm e2e big          # a >2 GiB stream, cancel, worker restart (slow)
//
// Needs Chrome (CHROME_PATH overrides the lookup) and ffmpeg + ffprobe on PATH.
// Env: E2E_WORK   scratch dir (default: a fresh one under the OS temp dir; point
//                 it at a real disk for E2E_BIG — it needs ~8 GB and /tmp is
//                 often RAM-backed)
//      E2E_KEEP   keep the scratch dir afterwards; the next run with the same
//                 E2E_WORK then reuses its fixtures (the slow part of `big`)
//      E2E_DEBUG  log every console line from the service worker / offscreen doc
//      E2E_HEADED show the browser
import { execFileSync } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const WORK = process.env.E2E_WORK ?? fs.mkdtempSync(path.join(os.tmpdir(), 'video-dl-e2e-'));
const WWW = path.join(WORK, 'www');
const DOWNLOADS = path.join(WORK, 'downloads');
const BIG = !!process.env.E2E_BIG;
const BIG_GB = Number(process.env.E2E_BIG_GB) || 2.2; // size of the `big` stream
const CHROME =
  process.env.CHROME_PATH ??
  [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => fs.existsSync(p));

const SLOW_MS = 2_500; // see the /slow/ route

// --- storage keys: these mirror src/shared/storage.ts ----------------------
const DETECTIONS_PREFIX = 'detections:'; // + tab id (session)
const JOB_PREFIX = 'job:'; // + detection id (session)
const PAUSE_KEY = 'detectPaused'; // (local)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll from Node. (Puppeteer's waitForFunction polls on requestAnimationFrame,
 *  which never fires in the background tab the panel lives in.) */
async function until(what, timeoutMs, fn) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(250)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

function ffmpeg(args, cwd) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
}

/** Packets per stream type, e.g. { video: 600, audio: 863 }. */
function packetCounts(file) {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-allowed_extensions', 'ALL', '-count_packets',
    '-show_entries', 'stream=codec_type,nb_read_packets', '-of', 'csv=p=0', file,
  ]).toString();
  return Object.fromEntries(out.trim().split('\n').map((l) => l.split(',')).map(([type, n]) => [type, Number(n)]));
}

// --- fixtures -------------------------------------------------------------
// Every small case is the same 20 s clip repackaged, so one packet count is the
// expected answer for all of them: a download that drops, duplicates or fails
// to decrypt anything shows up as a mismatch.
function makeFixtures(names) {
  const cache = path.join(WORK, 'fixtures.json');
  if (process.env.E2E_KEEP && fs.existsSync(cache)) {
    const kept = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (names.every((n) => kept.names.includes(n)) && kept.bigGb === BIG_GB) return kept.expected;
  }
  const dir = (name) => {
    const d = path.join(WWW, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const lavfi = (size, seconds) => [
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30`, '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', String(seconds),
  ];
  const src = path.join(WORK, 'src.mp4');
  ffmpeg([...lavfi('320x180', 20), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', src]);
  const expected = { default: packetCounts(src) };

  // HLS: master → one MPEG-TS media playlist with muxed audio.
  const ts = dir('hls-ts');
  ffmpeg(['-i', src, '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'seg%03d.ts', 'media.m3u8'], ts);
  fs.writeFileSync(path.join(ts, 'master.m3u8'),
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180\nmedia.m3u8\n');

  // HLS whose third segment doesn't exist (the others are hls-ts's).
  fs.writeFileSync(path.join(dir('hls-broken'), 'index.m3u8'),
    fs.readFileSync(path.join(ts, 'media.m3u8'), 'utf8').replace(/^seg(\d+)\.ts$/gm, (seg, n) => (n === '002' ? 'missing.ts' : `../hls-ts/${seg}`)));

  // X/Twitter serves a video as loose rendition playlists, told apart by the
  // resolution in their path. Two of them, both really hls-ts's playlist, with
  // slow segments so a test can act while one is downloading.
  for (const size of ['320x180', '640x360']) {
    fs.writeFileSync(path.join(dir(`amplify_video/1/pl/${size}`), 'media.m3u8'),
      fs.readFileSync(path.join(ts, 'media.m3u8'), 'utf8').replace(/^seg\d+\.ts$/gm, '/slow/hls-ts/$&'));
  }

  // HLS AES-128 with a key rotation: the first key uses the default IV (the
  // segment's media sequence number), the second an explicit IV attribute.
  {
    const aes = dir('hls-aes');
    const MEDIA_SEQUENCE = 7; // non-zero, so a wrong default IV can't pass by luck
    const keys = [randomBytes(16), randomBytes(16)];
    const explicitIv = randomBytes(16);
    keys.forEach((k, i) => fs.writeFileSync(path.join(aes, `key${i}.bin`), k));
    const segs = fs.readdirSync(ts).filter((f) => f.endsWith('.ts')).sort();
    const half = Math.ceil(segs.length / 2);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${MEDIA_SEQUENCE}`, '#EXT-X-PLAYLIST-TYPE:VOD'];
    segs.forEach((seg, n) => {
      const second = n >= half;
      if (n === 0) lines.push('#EXT-X-KEY:METHOD=AES-128,URI="key0.bin"');
      if (n === half) lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="key1.bin",IV=0x${explicitIv.toString('hex')}`);
      const iv = second ? explicitIv : Buffer.alloc(16);
      if (!second) iv.writeUInt32BE(MEDIA_SEQUENCE + n, 12);
      const cipher = createCipheriv('aes-128-cbc', keys[second ? 1 : 0], iv);
      fs.writeFileSync(path.join(aes, seg), Buffer.concat([cipher.update(fs.readFileSync(path.join(ts, seg))), cipher.final()]));
      lines.push('#EXTINF:4.0,', seg);
    });
    fs.writeFileSync(path.join(aes, 'index.m3u8'), [...lines, '#EXT-X-ENDLIST', ''].join('\n'));
  }

  // HLS: fMP4 segments + demuxed audio (#EXT-X-MEDIA audio group).
  ffmpeg(['-i', src, '-map', '0:v', '-map', '0:a', '-c', 'copy', '-f', 'hls', '-hls_time', '4',
    '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
    '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', '-master_pl_name', 'master.m3u8',
    '-hls_segment_filename', 'seg_%v_%03d.m4s', '-hls_fmp4_init_filename', 'init_%v.mp4', 'stream_%v.m3u8'], dir('hls-fmp4'));

  // DASH: static, SegmentTemplate + SegmentTimeline, separate video and audio.
  ffmpeg(['-i', src, '-map', '0:v', '-map', '0:a', '-c', 'copy', '-f', 'dash',
    '-seg_duration', '4', '-use_template', '1', '-use_timeline', '1', 'manifest.mpd'], dir('dash'));

  // Direct file, bigger than the 16 MiB its thumbnail is allowed to fetch.
  const file = path.join(dir('file'), 'video.mp4');
  ffmpeg([...lavfi('1280x720', 30), '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '1', '-pix_fmt', 'yuv420p',
    '-g', '60', '-c:a', 'aac', '-movflags', '+faststart', file]);
  expected.file = packetCounts(file);

  if (names.includes('big')) {
    // ~2.2 GB: a lossless 720p clip looped, cut straight into TS segments.
    // (Over Worker.postMessage's ~2 GiB ArrayBuffer cap — see offscreen/ffmpeg.ts.)
    const big = dir('big');
    const one = path.join(WORK, 'big-one.ts');
    ffmpeg([...lavfi('1280x720', 10), '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-g', '60', '-c:a', 'aac', '-f', 'mpegts', one]);
    const plays = Math.max(1, Math.round((BIG_GB * 1e9) / fs.statSync(one).size));
    ffmpeg(['-stream_loop', String(plays - 1), '-i', one, '-c', 'copy', '-f', 'hls', '-hls_time', '10', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', 'seg%04d.ts', 'index.m3u8'], big);
    fs.rmSync(one);
    expected.big = packetCounts(path.join(big, 'index.m3u8'));
  }
  fs.writeFileSync(cache, JSON.stringify({ names, bigGb: BIG_GB, expected }));
  return expected;
}

// --- fixture server -------------------------------------------------------
const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.ts': 'video/mp2t',
};
// The page only has to make the browser *request* the media so webRequest sees
// it: fetch() for a manifest, <video src> (resource type "media") for a file.
// The tab title becomes the default filename, so it names the case.
const page = (name) => `<!doctype html><title>e2e-${name}</title><video muted></video><script>
for (const u of new URLSearchParams(location.search).getAll('u')) {
  if (u.endsWith('.mp4')) document.querySelector('video').src = u; else fetch(u);
}
</script>`;

// Response bodies held half-sent by the /held/ route, until a test lets them go.
const held = [];
const releaseHeld = () => held.splice(0).forEach((send) => send());

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/page.html') {
      const name = (url.searchParams.get('case') ?? '').replace(/[^a-z0-9-]/g, '');
      return res.writeHead(200, { 'content-type': 'text/html' }).end(page(name));
    }
    // /protected/<path> is <path> behind hotlink protection: 403 unless the
    // request carries the fixture page as its Referer. The extension's own
    // fetches only get through if its Referer rewrite works.
    let pathname = path.normalize(url.pathname);
    if (pathname.startsWith('/protected/')) {
      const fromPage = (req.headers.referer ?? '').startsWith(`http://${req.headers.host}/page.html`);
      if (!fromPage) return res.writeHead(403).end('hotlinking forbidden');
      pathname = pathname.slice('/protected'.length);
    }
    // /slow/<path> is <path> with every media segment held back for SLOW_MS,
    // so a test can act while a job's fetches are in flight.
    let delay = 0;
    if (pathname.startsWith('/slow/')) {
      pathname = pathname.slice('/slow'.length);
      if (/\.(ts|m4s)$/.test(pathname)) delay = SLOW_MS;
    }
    // /held/<path> is <path> whose whole-file GET stops half-way until
    // releaseHeld(). Range requests (<video>, thumbnails) are served as usual.
    const hold = pathname.startsWith('/held/');
    if (hold) pathname = pathname.slice('/held'.length);
    const file = path.join(WWW, pathname);
    if (!file.startsWith(WWW) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    const size = fs.statSync(file).size;
    const head = { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'accept-ranges': 'bytes' };
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    setTimeout(() => {
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...head, 'content-length': size });
      if (hold) {
        const half = Math.floor(size / 2);
        fs.createReadStream(file, { end: half - 1 }).pipe(res, { end: false });
        return held.push(() => fs.createReadStream(file, { start: half }).pipe(res));
      }
      fs.createReadStream(file).pipe(res);
    }, delay);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// --- run ------------------------------------------------------------------
// url: what the fixture page loads. expected: key into the packet counts
// (default: the shared clip). renameTo: type a new name into the row first.
// scenario: which script to run (default: detect → thumbnail → download).
const CASES = {
  'hls-ts': { url: '/hls-ts/master.m3u8' },
  'hls-aes': { url: '/hls-aes/index.m3u8' },
  'hls-fmp4': { url: '/hls-fmp4/master.m3u8', renameTo: 'renamed clip' },
  dash: { url: '/dash/manifest.mpd' },
  file: { url: '/file/video.mp4', expected: 'file' },
  'hotlink-hls': { url: '/protected/hls-ts/master.m3u8' },
  'hotlink-file': { url: '/protected/file/video.mp4', expected: 'file' },
  'file-panel-close': { url: '/held/file/video.mp4', expected: 'file', scenario: 'filePanelClose' },
  paused: { url: '/hls-ts/master.m3u8', scenario: 'paused' },
  broken: { url: '/slow/hls-broken/index.m3u8', scenario: 'broken' },
  'cancel-early': { url: '/hls-ts/master.m3u8', scenario: 'cancelEarly' },
  crash: { url: '/slow/hls-ts/master.m3u8', scenario: 'crash' },
  'sw-stop': { url: '/slow/hls-ts/master.m3u8', scenario: 'swStop' },
  // A stream no other case loads, so its thumbnail can't come from the cache.
  'panel-close': { url: '/slow/hls-fmp4/master.m3u8', scenario: 'panelClose' },
  // Likewise its own stream; two tracks fetched in turn, so there is time to act.
  reopen: { url: '/slow/dash/manifest.mpd', scenario: 'reopen' },
  'clear-undo': { url: '/hls-ts/master.m3u8', scenario: 'clearUndo' },
  'rename-race': { url: '/hls-ts/master.m3u8', scenario: 'renameRace' },
  'group-pick': {
    url: '/amplify_video/1/pl/320x180/media.m3u8',
    more: '/amplify_video/1/pl/640x360/media.m3u8',
    scenario: 'groupPick',
  },
  ...(BIG ? { big: { url: '/big/index.m3u8', expected: 'big', scenario: 'big' } } : {}),
};
const wanted = process.argv.slice(2);
const unknown = wanted.filter((n) => !(n in CASES));
if (unknown.length) throw new Error(`unknown case(s): ${unknown.join(', ')} (have: ${Object.keys(CASES).join(', ')})`);
const names = Object.keys(CASES).filter((n) => (wanted.length ? wanted.includes(n) : n !== 'big'));

if (!fs.existsSync(path.join(DIST, 'manifest.json'))) throw new Error('dist/ is missing — run `pnpm build` first');
// `pnpm dev` overwrites dist/ with a build that loads everything from the dev server.
if (fs.readFileSync(path.join(DIST, 'service-worker-loader.js'), 'utf8').includes('localhost')) {
  throw new Error('dist/ holds a dev-server build (from `pnpm dev`) — run `pnpm build` first');
}
if (!CHROME) throw new Error('Chrome not found — set CHROME_PATH');

fs.mkdirSync(WORK, { recursive: true });
console.log(`work dir: ${WORK}`);
const expected = makeFixtures(names);

// Point the profile's download folder at DOWNLOADS. (CDP's
// Browser.setDownloadBehavior would also work, but it renames every file to a
// GUID, hiding the filename the extension chose.)
for (const stale of [DOWNLOADS, path.join(WORK, 'profile')]) fs.rmSync(stale, { recursive: true, force: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });
fs.mkdirSync(path.join(WORK, 'profile/Default'), { recursive: true });
fs.writeFileSync(
  path.join(WORK, 'profile/Default/Preferences'),
  JSON.stringify({ download: { default_directory: DOWNLOADS, prompt_for_download: false } }),
);

const server = await serve();
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: !process.env.E2E_HEADED,
  pipe: true, // installExtension() needs the pipe transport
  enableExtensions: true,
  userDataDir: path.join(WORK, 'profile'),
  args: ['--no-first-run', '--no-default-browser-check'],
});

let failed = false;
try {
  const { id } = await browser.installExtension(DIST);

  const isOurWorker = (t) => t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${id}/`);
  // Puppeteer starts every new target paused, and now and then never lets a
  // restarted service worker go. Such a worker runs nothing: no event or message
  // reaches it, and a job's record stops changing. Letting go of a running one
  // does nothing.
  const release = async (target) => {
    const session = await target.createCDPSession();
    await session.send('Runtime.runIfWaitingForDebugger');
    await session.detach();
  };

  // Surface extension-side errors (service worker, offscreen doc) in the log.
  const watch = async (target) => {
    if (!target.url().startsWith(`chrome-extension://${id}/`)) return;
    const isWorker = target.type() === 'service_worker';
    if (isWorker) await release(target).catch(() => void 0);
    const what = isWorker ? 'sw' : path.basename(target.url());
    const source = isWorker ? await target.worker() : await target.asPage().catch(() => null);
    source?.on('console', (m) => {
      if (process.env.E2E_DEBUG || m.type() === 'error') console.log(`  [${what}] ${m.text()}`);
    });
  };
  browser.on('targetcreated', (t) => void watch(t).catch(() => void 0));
  for (const t of browser.targets()) void watch(t).catch(() => void 0);
  // Requests made before the worker has its listeners are never detected.
  await until('the service worker to be listening', 15_000, async () => {
    const target = browser.targets().find(isOurWorker);
    if (!target) return false;
    await release(target).catch(() => void 0);
    const worker = await target.worker();
    return worker.evaluate(() => chrome.webRequest.onHeadersReceived.hasListeners()).catch(() => false);
  });

  // The side panel is an ordinary extension page; opened as a tab it behaves
  // the same and follows whichever tab is active.
  const site = await browser.newPage();
  const panel = await browser.newPage();
  panel.on('pageerror', (e) => console.log('  [panel error]', e.message));
  // The site tab is in front, which leaves this one hidden — and Chrome won't
  // load a <video> in a hidden tab, so no thumbnail would ever appear. A real
  // side panel is visible; make this tab count as visible too.
  await panel.emulateFocusedPage(true);
  await panel.goto(`chrome-extension://${id}/src/sidepanel/index.html`);

  // --- panel: every selector and aria-label the harness uses is in this block --
  // A row is addressed by the end of its manifest URL.
  const ROW = '.row';
  const NAME = 'input.name'; // its title ends with the manifest URL
  const DOWNLOAD = 'button.dl';
  const QUALITY = 'select[aria-label="Quality"]';
  const row = (urlPath) =>
    panel.$$eval(
      ROW,
      (rows, urlPath, NAME, DOWNLOAD, QUALITY) => {
        const el = rows.find((r) => r.querySelector(NAME)?.title.endsWith(urlPath));
        return (
          el && {
            name: el.querySelector(NAME).value,
            phase: el.querySelector('.phase')?.dataset.phase ?? null, // set while a job is running
            status: el.querySelector('.phase')?.textContent ?? null,
            quality: el.querySelector(QUALITY)?.selectedOptions[0]?.text ?? null, // only with several to choose from
            saved: !!el.querySelector('.saved'),
            error: el.querySelector('.err')?.textContent ?? null,
            canDownload: !!el.querySelector(DOWNLOAD),
            hasThumbnail: !!el.querySelector('.thumb img'),
          }
        );
      },
      urlPath,
      NAME,
      DOWNLOAD,
      QUALITY,
    );
  const inRow = (urlPath, action, arg, thenClick) =>
    panel.$$eval(
      ROW,
      (rows, urlPath, action, arg, thenClick, NAME) => {
        const el = rows.find((r) => r.querySelector(NAME)?.title.endsWith(urlPath));
        if (action === 'rename') {
          // React-controlled input: set through the native setter, then blur to commit.
          const input = el.querySelector(NAME);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, arg);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
          input.blur();
          // In the same task: before anything the blur sent can have come back.
          if (thenClick) el.querySelector(thenClick).click();
        } else {
          el.querySelector(action).click();
        }
      },
      urlPath,
      action,
      arg,
      thenClick,
      NAME,
    );
  const startDownload = (urlPath) => inRow(urlPath, DOWNLOAD);
  const cancelJob = (urlPath) => inRow(urlPath, '.progress button');
  const renameRow = (urlPath, name) => inRow(urlPath, 'rename', name);
  const renameAndDownload = (urlPath, name) => inRow(urlPath, 'rename', name, DOWNLOAD);
  const rowCount = () => panel.$$eval(ROW, (els) => els.length);
  const rowTexts = () => panel.$$eval(ROW, (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ')));
  const click = (selector) => panel.$eval(selector, (b) => b.click());
  const pauseDetection = () => click('button[aria-label="Pause detection"]');
  const resumeDetection = () => click('button[aria-label="Resume detection"]');
  const clearList = () => click('button[aria-label="Clear detected list"]');
  const undoClear = () => click('header .banner button');
  const clearFinished = () => panel.$$eval('.link-btn', (bs) => bs.forEach((b) => b.click()));
  /** Count the rows put on screen from now on; resolves to the function that reads the count. */
  const countRowsAdded = async () => {
    await panel.evaluate((ROW) => {
      window.rowsAdded = 0;
      new MutationObserver((records) => {
        for (const { addedNodes } of records) {
          for (const n of addedNodes) if (n.nodeType === 1 && (n.matches(ROW) || n.querySelector(ROW))) window.rowsAdded++;
        }
      }).observe(document.body, { childList: true, subtree: true });
    }, ROW);
    return () => panel.evaluate(() => window.rowsAdded);
  };

  /** The active tab's stored detections. */
  const storedDetections = () =>
    panel.evaluate(async (prefix) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const key = `${prefix}${tab.id}`;
      return (await chrome.storage.session.get(key))[key] ?? [];
    }, DETECTIONS_PREFIX);

  const open = async (name, urls) => {
    const query = urls.map((u) => `&u=${encodeURIComponent(u)}`).join('');
    await site.goto(`${origin}/page.html?case=${name}${query}`);
    await site.bringToFront(); // tabs.onActivated → the panel switches to this tab
    await until(`${urls.length} detection row(s) for this page`, 20_000, async () => {
      const rows = await Promise.all(urls.map(row));
      const count = await rowCount();
      return count === urls.length && rows.every((r) => r?.canDownload && r.name === `e2e-${name}`);
    });
  };

  const offscreenClosed = () =>
    until('the offscreen document to close itself', 15_000, () =>
      browser.targets().every((t) => !t.url().endsWith('/offscreen.html')),
    );

  // Chrome stops an idle extension service worker after ~30 s, whatever the
  // rest of the extension is doing. Stop it now; the next event restarts it.
  const stopServiceWorker = async () => {
    // Ask Chrome which worker instance is running, so this can't pass just
    // because Puppeteer's target list missed it. (A job's progress messages
    // restart the worker at once: wait for this instance to go, not for none.)
    const instance = () =>
      panel.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] }).then((c) => c[0]?.contextId ?? null));
    const before = await instance();
    const target = browser.targets().find(isOurWorker);
    if (target) await (await target.worker()).close();
    await until('the service worker to stop', 5_000, async () => before === null || (await instance()) !== before);
  };

  // Every Referer rule is temporary; one still there after a job is a leak.
  // (noRefererRules also checks for leftover job files.)
  const rules = () => panel.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  // A job stages its files on disk (OPFS, src/shared/jobFiles.ts); any still
  // there once its download is over are a leak of up to twice the video's size.
  const jobFiles = () =>
    panel.evaluate(async () => {
      const jobs = await (await navigator.storage.getDirectory()).getDirectoryHandle('jobs').catch(() => null);
      const names = [];
      if (jobs) for await (const name of jobs.keys()) names.push(name);
      return names;
    });
  const noRefererRules = async () => {
    await until('the Referer rules to be removed', 5_000, async () => (await rules()).length === 0).catch(async () => {
      throw new Error(`Referer rule(s) left behind: ${JSON.stringify((await rules()).map((r) => [r.id, r.condition.urlFilter]))}`);
    });
    await until("the jobs' files to be deleted", 10_000, async () => (await jobFiles()).length === 0).catch(async () => {
      throw new Error(`job files left behind: ${JSON.stringify(await jobFiles())}`);
    });
  };

  /** Wait for a row's running job to end, then check the file that landed in DOWNLOADS. */
  const finished = async (urlPath, filename, want, timeoutMs = 120_000) => {
    const end = await until(`${filename} to finish`, timeoutMs, async () => {
      const r = await row(urlPath);
      return r.saved || r.error ? r : null;
    });
    if (end.error) throw new Error(`panel reported: ${end.error}`);

    // "Saved" means the download was handed to Chrome; wait until the
    // downloads API says the file is completely on disk.
    const file = path.join(DOWNLOADS, filename);
    await until(`${file} to be written`, timeoutMs, async () => {
      const pattern = `${filename.replace(/[.()]/g, '\\$&')}$`;
      const [item] = await panel.evaluate((p) => chrome.downloads.search({ filenameRegex: p }), pattern);
      if (item?.state === 'interrupted') throw new Error(`download interrupted: ${item.error}`);
      return item?.state === 'complete' && fs.existsSync(file);
    }).catch(async (e) => {
      const all = await panel.evaluate(() => chrome.downloads.search({}));
      const seen = all.map((d) => `${path.basename(d.filename) || d.url.slice(0, 60)} ${d.state} ${d.error ?? ''}`);
      throw new Error(`${e.message}; downloads: ${JSON.stringify(seen)}`);
    });
    const got = packetCounts(file);
    if (got.video !== want.video || got.audio !== want.audio) {
      throw new Error(`${filename}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
    return `${(fs.statSync(file).size / 1e6).toFixed(1)} MB, ${got.video} video + ${got.audio} audio packets`;
  };
  const download = async (urlPath, ...rest) => {
    await startDownload(urlPath);
    return finished(urlPath, ...rest);
  };
  /** The row's job ended without saving: cancelled (or never started). */
  const idle = (r) => !r.phase && r.canDownload && !r.saved && !r.error;

  // The default scenario: detect → thumbnail → (rename) → download → verify.
  const scenario = async (name, c) => {
    await open(name, [c.url]);
    await until('a thumbnail', 30_000, async () => (await row(c.url)).hasThumbnail);
    if (c.renameTo) {
      await renameRow(c.url, c.renameTo);
      // The name round-trips through the service worker's store.
      await until('the rename to be stored', 5_000, async () => (await storedDetections())[0]?.customName === c.renameTo);
    }
    const summary = await download(c.url, `${c.renameTo ?? `e2e-${name}`}.mp4`, expected[c.expected ?? 'default']);
    await offscreenClosed();
    await noRefererRules();
    return summary;
  };

  // Pausing detection has to hold across a service-worker restart: the request
  // that wakes the worker must not be detected before the flag is read back.
  const pausedScenario = async (name, c) => {
    const isPaused = () => panel.evaluate((key) => chrome.storage.local.get(key).then((r) => !!r[key]), PAUSE_KEY);
    await pauseDetection();
    await until('detection to be paused', 5_000, isPaused);
    // The media request is the first thing the restarted worker sees.
    await site.goto(`${origin}/page.html?case=${name}`);
    await site.bringToFront();
    await stopServiceWorker();
    const fetched = await site.evaluate((u) => fetch(u).then((r) => r.ok), c.url);
    if (!fetched) throw new Error('the page could not fetch the playlist');
    await sleep(3_000);
    const rows = await rowCount();
    await resumeDetection();
    await until('detection to resume', 5_000, async () => !(await isPaused()));
    if (rows) throw new Error(`${rows} stream(s) detected while detection was paused`);
    return `nothing detected while paused; then ${await scenario(name, c)}`;
  };

  // >2 GiB stream with a small job queued behind it. Cancelling the big one
  // mid-remux has to kill ffmpeg, let the queued job run on a fresh ffmpeg, and
  // only then close the offscreen document. Then the big one, start to finish.
  const bigScenario = async (name, c) => {
    const small = '/hls-ts/master.m3u8';
    await open(name, [c.url, small]);
    await renameRow(small, 'e2e-queued');
    await startDownload(c.url);
    await startDownload(small);
    await until('the big job to reach remux', 10 * 60_000, async () => {
      const r = await row(c.url);
      if (r.error || r.saved) throw new Error(`the big job ended before its remux: ${JSON.stringify(r)}`);
      return r.phase?.startsWith('remux');
    });
    await cancelJob(c.url);
    await until('the big job to show as cancelled', 30_000, async () => idle(await row(c.url)));
    const queued = await until('the queued job to finish', 60_000, async () => {
      const r = await row(small);
      return r.saved || r.error ? r : null;
    });
    if (queued.error) throw new Error(`queued job failed after the cancel: ${queued.error}`);
    const got = packetCounts(path.join(DOWNLOADS, 'e2e-queued.mp4'));
    if (got.video !== expected.default.video) throw new Error(`queued job: got ${JSON.stringify(got)}`);
    await offscreenClosed();
    if (fs.existsSync(path.join(DOWNLOADS, `e2e-${name}.mp4`))) throw new Error('the cancelled job still saved a file');

    // And once more to the end, with the service worker stopped mid-download:
    // the job lives in the offscreen document and must not depend on it.
    const stopped = until('the big job to be fetching', 5 * 60_000, async () => (await row(c.url))?.phase?.startsWith('segments'))
      .then(stopServiceWorker)
      .then(() => true, () => false);
    const summary = await download(c.url, `e2e-${name}.mp4`, expected[c.expected], 20 * 60_000);
    if (!(await stopped)) throw new Error('could not stop the service worker mid-download');
    await offscreenClosed();
    await noRefererRules();
    return `${summary} (after: cancel mid-remux, queued job ok, service worker stopped mid-download)`;
  };

  // The service worker is stopped while a job runs, as Chrome does to an idle
  // one. The job is in the offscreen document; the worker has to come back to
  // record its progress and to save the file.
  const swStopScenario = async (name, c) => {
    await open(name, [c.url]);
    // "manifest" lasts until the first (slow) segments land.
    const stopped = until('the job to be fetching', 30_000, async () => (await row(c.url))?.phase?.startsWith('manifest'))
      .then(stopServiceWorker)
      .then(() => true, () => false);
    const summary = await download(c.url, `e2e-${name}.mp4`, expected.default);
    if (!(await stopped)) throw new Error('could not stop the service worker mid-download');
    await offscreenClosed();
    await noRefererRules();
    return `service worker stopped mid-download; ${summary}`;
  };

  // One segment 404s while the job's other fetches are still in flight and a
  // second job waits behind it. The failure has to stick (late fetches must not
  // bring the progress bar back), and the queued job has to run.
  const brokenScenario = async (name, c) => {
    const good = '/slow/hls-ts/master.m3u8';
    await open(name, [c.url, good]);
    await renameRow(good, 'e2e-after-broken');
    await startDownload(c.url);
    await startDownload(good);
    await until('the broken job to fail', 30_000, async () => (await row(c.url)).error);
    const summary = await finished(good, 'e2e-after-broken.mp4', expected.default);
    const after = await row(c.url);
    if (!after.error || after.phase) throw new Error(`the failed job came back to life: ${JSON.stringify(after)}`);
    await offscreenClosed();
    await noRefererRules();
    return `failure reported and kept; queued job: ${summary}`;
  };

  // Cancel in the instant after Download, before the offscreen document exists
  // to hear it. The job must still end up cancelled, not downloaded.
  const cancelEarlyScenario = async (name, c) => {
    await open(name, [c.url]);
    await startDownload(c.url);
    await cancelJob(c.url);
    const end = await until('the job to end', 30_000, async () => {
      const r = await row(c.url);
      return r.phase ? null : r;
    });
    await sleep(1_000);
    if (!idle(end) || fs.existsSync(path.join(DOWNLOADS, `e2e-${name}.mp4`))) {
      throw new Error(`the job ran although it was cancelled: ${JSON.stringify(end)}`);
    }
    await offscreenClosed();
    await noRefererRules();
    return 'cancelled before the offscreen document was up; nothing saved';
  };

  // The offscreen document dies mid-job (in real life: out of memory). The
  // panel has to notice and fail the job, and a new download has to work.
  const crashScenario = async (name, c) => {
    await open(name, [c.url]);
    await startDownload(c.url);
    // "manifest" lasts until the first (slow) segments land.
    await until('the job to be fetching', 30_000, async () => (await row(c.url)).phase?.startsWith('manifest'));
    const doc = browser.targets().find((t) => t.url().endsWith('/offscreen.html'));
    await (await doc.asPage()).close();
    const error = await until('the panel to report the dead job', 30_000, async () => (await row(c.url)).error);
    await noRefererRules();
    const summary = await download(c.url, `e2e-${name}.mp4`, expected.default);
    await offscreenClosed();
    return `reported "${error}"; retry: ${summary}`;
  };

  // The panel goes away while a thumbnail is being made, i.e. with a Referer
  // rule of its own installed. The rule must not outlive the page.
  const panelCloseScenario = async (name, c) => {
    await open(name, [c.url]);
    const mine = await until("the thumbnail's Referer rule", 10_000, async () => {
      const ids = (await rules()).map((r) => r.id);
      return ids.length ? ids : null;
    });
    await panel.reload(); // unloads the page, as closing the side panel does
    await until('the old page\'s rules to be removed', 5_000, async () => {
      const ids = (await rules()).map((r) => r.id);
      return mine.every((id) => !ids.includes(id));
    });
    await until('a thumbnail in the reopened panel', 30_000, async () => (await row(c.url))?.hasThumbnail);
    await noRefererRules();
    return 'no Referer rule left by the page that went away mid-thumbnail';
  };

  // A download outlives the panel that started it, and the page it came from: a
  // reopened panel still lists it, can cancel it, and learns how it ended.
  const reopenScenario = async (name, c) => {
    const panelUrl = panel.url();
    const running = () => until('the job to be running', 30_000, async () => {
      const phase = (await row(c.url))?.phase;
      return phase && !phase.startsWith('preparing');
    });
    const listedRunning = async () => {
      const r = await until('the running job to be listed again', 5_000, () => row(c.url));
      if (!r.phase) throw new Error(`the job is listed but not running: ${JSON.stringify(r)}`);
    };
    const saved = () => until('the row to show as saved', 5_000, async () => (await row(c.url))?.saved);

    await open(name, [c.url]);
    await until('a thumbnail', 30_000, async () => (await row(c.url)).hasThumbnail);
    await startDownload(c.url);
    await running();
    await site.goto(`${origin}/page.html?case=elsewhere`); // clears the tab's detections
    await panel.reload();
    await listedRunning();
    await cancelJob(c.url);
    await until('the job to show as cancelled', 30_000, async () => idle(await row(c.url)));
    await offscreenClosed();
    await noRefererRules();
    if (fs.existsSync(path.join(DOWNLOADS, `e2e-${name}.mp4`))) throw new Error('the cancelled job still saved a file');

    // Again: reopened mid-job, then closed until the job is over.
    await startDownload(c.url);
    await running();
    await panel.reload();
    await listedRunning();
    await panel.goto('about:blank');
    await offscreenClosed();
    await sleep(3_000); // longer than the panel's watchdog waits
    await panel.goto(panelUrl);
    await saved();
    await sleep(3_000);
    const summary = await finished(c.url, `e2e-${name}.mp4`, expected.default);
    await noRefererRules();
    await panel.reload();
    await saved();
    // The record remembers which download it became ("Show in folder").
    const downloadId = await panel.evaluate(async (prefix) => {
      const all = await chrome.storage.session.get(null);
      return Object.entries(all).find(([k]) => k.startsWith(prefix))?.[1].progress.downloadId;
    }, JOB_PREFIX);
    if (typeof downloadId !== 'number') throw new Error(`no downloadId in the job's record: ${downloadId}`);
    return `cancelled from a reopened panel; finished with the panel closed: ${summary}`;
  };

  // A direct file's download doesn't depend on the panel: closed mid-body, it
  // still lands in Downloads.
  const filePanelCloseScenario = async (name, c) => {
    const panelUrl = panel.url();
    await open(name, [c.url]);
    await startDownload(c.url);
    await until('the file to be half-way', 30_000, async () => held.length && (await row(c.url)).phase === 'saving');
    await panel.goto('about:blank');
    await sleep(1_000);
    releaseHeld();
    const file = path.join(DOWNLOADS, `e2e-${name}.mp4`);
    try {
      await until('the file to land with the panel closed', 30_000, () => fs.existsSync(file));
    } finally {
      await panel.goto(panelUrl);
    }
    const summary = await finished(c.url, `e2e-${name}.mp4`, expected[c.expected]);
    await offscreenClosed();
    await noRefererRules();
    return `panel closed mid-download; ${summary}`;
  };

  // "Clear list" only hides rows until its undo window (5 s) closes: Undo
  // brings them back for good, and without it they are dismissed for real,
  // whatever has become of the panel or the service worker by then.
  const clearUndoScenario = async (name, c) => {
    const panelUrl = panel.url();
    const stored = async () => (await storedDetections()).length;
    // The toolbar badge counts what the list shows.
    const badge = () =>
      panel.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        return chrome.action.getBadgeText({ tabId: tab.id });
      });
    const clear = async () => {
      await clearList();
      await until('the row to be hidden', 5_000, async () => !(await row(c.url)));
    };

    await open(name, [c.url]);
    await clear();
    if (!(await stored())) throw new Error('the detection was dismissed before the undo window closed');
    await until('the badge to stop counting the cleared row', 2_000, async () => (await badge()) === '');
    await undoClear();
    await until('the row to come back', 5_000, () => row(c.url));
    await until('the badge to count the row again', 5_000, async () => (await badge()) === '1');
    await sleep(6_000); // past the window: an undone clear must not be committed
    if (!(await row(c.url)) || !(await stored())) throw new Error('the clear was committed although it was undone');

    await clear();
    const rowsAdded = await countRowsAdded();
    await until('the clear to be committed', 10_000, async () => !(await stored()));
    if (await row(c.url)) throw new Error('the row is back after its clear was committed');
    if (await rowsAdded()) throw new Error('the cleared row was shown again while its clear was committed');

    // The panel is closed inside the window. What a closing side panel sends is
    // not delivered; this tab's would be, so they are dropped here.
    await open(name, [c.url]);
    await clear();
    await panel.evaluate(() => {
      chrome.runtime.sendMessage = () => Promise.reject(new Error('the panel is closing'));
    });
    await panel.goto('about:blank');
    await sleep(6_000);
    await panel.goto(panelUrl);
    if (await stored()) throw new Error('closing the panel inside the undo window kept the cleared row');

    // The service worker is stopped inside the window: the wait must not be
    // something it only had in memory.
    await open(name, [c.url]);
    await clear();
    await stopServiceWorker();
    await sleep(6_000);
    await site.evaluate(() => fetch('/page.html')); // any request wakes the worker
    await until('the restarted worker to commit the clear', 10_000, async () => !(await stored()));
    await noRefererRules();
    return 'undo kept the detection; an expired clear dismissed it, also with the panel closed or the worker restarted';
  };

  // A name is typed and Download pressed before the rename has been through
  // the service worker and back. The file still gets the typed name, and so
  // does the job's record ("download again").
  const renameRaceScenario = async (name, c) => {
    const typed = 'typed then clicked';
    await open(name, [c.url]);
    await renameAndDownload(c.url, typed);
    const summary = await finished(c.url, `${typed}.mp4`, expected.default, 20_000);
    // The row was drawn again under Downloads; it must not have gone back to the old name.
    const shown = (await row(c.url)).name;
    if (shown !== typed) throw new Error(`saved as "${typed}", but the row shows "${shown}"`);
    const recorded = await panel.evaluate(async (prefix) => {
      const all = await chrome.storage.session.get(null);
      return Object.entries(all).find(([k]) => k.startsWith(prefix))?.[1].detection.customName;
    }, JOB_PREFIX);
    if (recorded !== typed) throw new Error(`the job's record is named ${JSON.stringify(recorded)}`);
    const listed = (await storedDetections())[0]?.customName;
    if (listed !== typed) throw new Error(`the detection is named ${JSON.stringify(listed)}`);
    await offscreenClosed();
    await noRefererRules();
    return `name typed and Download pressed at once; ${summary}`;
  };

  // X/Twitter's loose renditions are one row, whose quality list is re-sorted
  // as they turn up. The quality that was started is still the one named while
  // it downloads, and the one offered afterwards.
  const groupPickScenario = async (name, c) => {
    await open(name, [c.url]);
    await startDownload(c.url);
    await until('the job to be running', 30_000, async () => (await row(c.url)).phase);
    await site.evaluate((u) => fetch(u).then((r) => r.ok), c.more);
    // With a second quality the row says which one is downloading.
    const naming = await until('the second rendition to be listed', 10_000, async () => {
      const r = await row(c.url);
      if (!r.phase) throw new Error(`the job ended before the second rendition was listed: ${JSON.stringify(r)}`);
      return / · (\d+p)$/.exec(r.status)?.[1];
    });
    if (naming !== '180p') throw new Error(`180p is downloading, but the row says ${naming}`);
    const summary = await finished(c.url, `e2e-${name}.mp4`, expected.default);
    const offered = (await row(c.url)).quality;
    if (offered !== '180p') throw new Error(`180p was downloaded, but the row now offers ${offered}`);
    await offscreenClosed();
    await noRefererRules();
    return `the started quality stayed named when a higher one was listed; ${summary}`;
  };

  const SCENARIOS = {
    reopen: reopenScenario,
    clearUndo: clearUndoScenario,
    renameRace: renameRaceScenario,
    groupPick: groupPickScenario,
    paused: pausedScenario,
    big: bigScenario,
    swStop: swStopScenario,
    broken: brokenScenario,
    cancelEarly: cancelEarlyScenario,
    crash: crashScenario,
    panelClose: panelCloseScenario,
    filePanelClose: filePanelCloseScenario,
  };

  for (const name of names) {
    const started = Date.now();
    let result;
    try {
      const c = CASES[name];
      const summary = await (SCENARIOS[c.scenario] ?? scenario)(name, c);
      result = `ok    ${summary}, ${((Date.now() - started) / 1000).toFixed(1)}s`;
      // Forget finished jobs so the next case starts from an empty panel.
      await clearFinished();
    } catch (e) {
      failed = true;
      releaseHeld();
      const rows = await rowTexts().catch(() => []);
      result = `FAIL  ${e.message}\n          panel rows: ${JSON.stringify(rows)}`;
      await panel.reload().catch(() => void 0);
      // Whatever the failed case left behind must not fail the next one.
      await panel
        .evaluate(async (prefix) => {
          const left = await chrome.declarativeNetRequest.getSessionRules();
          await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: left.map((r) => r.id) });
          const stored = Object.keys(await chrome.storage.session.get(null));
          await chrome.storage.session.remove(stored.filter((k) => k.startsWith(prefix)));
        }, JOB_PREFIX)
        .catch(() => void 0);
    }
    console.log(`${name.padEnd(12)} ${result}`);
  }
} finally {
  await browser.close();
  server.close();
  if (!process.env.E2E_KEEP) fs.rmSync(WORK, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
