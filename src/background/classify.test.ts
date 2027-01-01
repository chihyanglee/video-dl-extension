import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { CapturedHeaders } from '../shared/types';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { classifyDash, classifyFile, classifyHls, type Candidate } from './classify';
import { getDetections, patchDetection } from './store';

let browser: ReturnType<typeof installFakeBrowser>;

/** What the network answers: a body, a status, or (undefined body) a failure. */
let responses: Map<string, string | { status: number } | Error>;
/** Every request made, with the session rules in place while it ran. */
let requests: { url: string; init?: RequestInit; rules: chrome.declarativeNetRequest.Rule[] }[];

beforeEach(() => {
  vi.useRealTimers();
  browser = installFakeBrowser();
  browser.tabs.set(1, { title: 'A page' });
  responses = new Map();
  requests = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, init, rules: browser.rules() });
    const r = responses.get(url) ?? { status: 404 };
    if (r instanceof Error) throw r;
    return typeof r === 'string' ? new Response(r) : new Response('', r);
  });
});

const candidate = (url: string, headers: CapturedHeaders = {}): Candidate => ({
  url,
  tabId: 1,
  pageUrl: 'https://page.example/watch',
  headers,
});
const rows = () => getDetections(1);
const fetched = () => requests.map((r) => r.url);

const media = ({ key = '', end = true, dir = '' } = {}) =>
  [
    '#EXTM3U',
    ...(key ? [`#EXT-X-KEY:METHOD=${key},URI="k.bin"`] : []),
    '#EXTINF:4,',
    `${dir}s0.ts`,
    '#EXTINF:4,',
    `${dir}s1.ts`,
    ...(end ? ['#EXT-X-ENDLIST'] : []),
  ].join('\n');

// --- plain HLS -------------------------------------------------------------

const MASTER = 'https://cdn.example/v/master.m3u8';
const HIGH = 'https://cdn.example/v/720/index.m3u8';
const LOW = 'https://cdn.example/v/360/index.m3u8';
// Lowest first: the parser sorts, and the probe must take the top one.
const masterText = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
  '360/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
  '720/index.m3u8',
].join('\n');

function serveMaster(top = media({ key: 'AES-128' })): void {
  responses.set(MASTER, masterText);
  responses.set(HIGH, top);
  responses.set(LOW, media());
}

describe('HLS', () => {
  it('lists a master playlist once, described by its top variant', async () => {
    serveMaster();
    await classifyHls(candidate(MASTER));

    expect(await rows()).toMatchObject([
      {
        kind: 'master',
        manifestUrl: MASTER,
        pageUrl: 'https://page.example/watch',
        pageTitle: 'A page',
        variants: [
          { url: HIGH, height: 720 },
          { url: LOW, height: 360 },
        ],
        durationSec: 8,
        encryption: 'aes-128',
        live: false,
        supported: true,
      },
    ]);
    expect(fetched()).toEqual([MASTER, HIGH]);
  });

  it('takes live from the top variant', async () => {
    serveMaster(media({ end: false }));
    await classifyHls(candidate(MASTER));
    expect(await rows()).toMatchObject([{ live: true, supported: false, unsupportedReason: 'Live stream' }]);
  });

  it('lists a master whose top variant cannot be probed', async () => {
    serveMaster();
    responses.set(HIGH, { status: 403 });
    await classifyHls(candidate(MASTER));
    const [row] = await rows();
    expect(row).toMatchObject({ encryption: 'none', live: false, supported: true });
    expect(row.durationSec).toBeUndefined();
  });

  it('adds no row for a variant of a listed master', async () => {
    serveMaster();
    await classifyHls(candidate(MASTER));
    await classifyHls(candidate(LOW));
    await classifyHls(candidate(HIGH));
    expect(await rows()).toMatchObject([{ manifestUrl: MASTER }]);
  });

  it('folds variant rows seen first into the master', async () => {
    serveMaster();
    await classifyHls(candidate(LOW));
    await classifyHls(candidate(HIGH));
    expect(await rows()).toHaveLength(2);
    await classifyHls(candidate(MASTER));
    expect(await rows()).toMatchObject([{ kind: 'master', manifestUrl: MASTER }]);
  });

  it("gives the master the name the user gave one of its variant rows", async () => {
    serveMaster();
    const OTHER = 'https://cdn.example/other/index.m3u8';
    responses.set(OTHER, media());
    await classifyHls(candidate(OTHER)); // another video, renamed too
    await classifyHls(candidate(LOW));
    await classifyHls(candidate(HIGH));
    const [other, , high] = await rows();
    await patchDetection(1, other.id, { customName: 'other' });
    await patchDetection(1, high.id, { customName: 'mine' });
    await classifyHls(candidate(MASTER));
    expect(await rows()).toMatchObject([
      { manifestUrl: OTHER, customName: 'other' },
      { manifestUrl: MASTER, customName: 'mine' },
    ]);
  });

  it('lists a media playlist on its own', async () => {
    responses.set(LOW, media());
    await classifyHls(candidate(LOW));
    expect(await rows()).toMatchObject([
      {
        kind: 'media',
        variants: [{ url: LOW, bandwidth: 0 }],
        durationSec: 8,
        encryption: 'none',
        live: false,
        supported: true,
      },
    ]);
  });

  it('lists a playlist without ENDLIST as a live stream it cannot download', async () => {
    responses.set(LOW, media({ end: false }));
    await classifyHls(candidate(LOW));
    expect(await rows()).toMatchObject([{ live: true, supported: false, unsupportedReason: 'Live stream' }]);
  });

  it('lists an unsupported key method as DRM-protected', async () => {
    responses.set(LOW, media({ key: 'SAMPLE-AES' }));
    await classifyHls(candidate(LOW));
    expect(await rows()).toMatchObject([
      { encryption: 'unsupported-drm', supported: false, unsupportedReason: 'DRM-protected' },
    ]);
  });

  it('does not list an audio-only rendition', async () => {
    const aud = 'https://cdn.example/v/aud/index.m3u8';
    const mp4a = 'https://cdn.example/v/mp4a/index.m3u8';
    const bySegment = 'https://cdn.example/v/sound.m3u8';
    responses.set(aud, media());
    responses.set(mp4a, media());
    responses.set(bySegment, media({ dir: 'aud/' }));
    for (const url of [aud, mp4a, bySegment]) await classifyHls(candidate(url));
    expect(await rows()).toEqual([]);
  });

  it('stores nothing, and does not throw, when there is no playlist to read', async () => {
    const html = 'https://cdn.example/page.m3u8';
    const forbidden = 'https://cdn.example/403.m3u8';
    const failed = 'https://cdn.example/fail.m3u8';
    const empty = 'https://cdn.example/empty.m3u8';
    responses.set(html, '<!doctype html>');
    responses.set(forbidden, { status: 403 });
    responses.set(failed, new TypeError('Failed to fetch'));
    responses.set(empty, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n'); // a master with no variants
    for (const url of [html, forbidden, failed, empty]) await classifyHls(candidate(url));
    expect(await rows()).toEqual([]);
    expect(browser.session).toEqual({});
  });

  it("titles a row 'video' when the tab is gone", async () => {
    browser.tabs.clear();
    responses.set(LOW, media());
    await classifyHls(candidate(LOW));
    expect(await rows()).toMatchObject([{ pageTitle: 'video' }]);
  });

  it('keeps one row when the same manifest is classified twice at once', async () => {
    serveMaster();
    await Promise.all([classifyHls(candidate(MASTER)), classifyHls(candidate(MASTER))]);
    expect(await rows()).toHaveLength(1);
  });
});

// --- X/Twitter loose renditions --------------------------------------------

const X = 'https://video.twimg.com/amplify_video/123';
const X_MASTER = `${X}/pl/master.m3u8`;
const X_AUDIO = `${X}/pl/mp4a/128000/a.m3u8`;
const X_360 = `${X}/pl/avc1/640x360/v.m3u8`;
const X_720 = `${X}/pl/avc1/1280x720/v.m3u8`;
const X_1080 = `${X}/pl/avc1/1920x1080/v.m3u8`;
const xMasterText = [
  '#EXTM3U',
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="mp4a/128000/a.m3u8"`,
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="a"',
  'avc1/1280x720/v.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="a"',
  'avc1/640x360/v.m3u8',
].join('\n');

function serveX(): void {
  responses.set(X_MASTER, xMasterText);
  for (const url of [X_AUDIO, X_360, X_720, X_1080]) responses.set(url, media());
}
const see = async (...urls: string[]) => {
  for (const url of urls) await classifyHls(candidate(url));
};

describe('X/Twitter renditions', () => {
  beforeEach(serveX);

  it('lists an audio rendition seen first as not downloadable yet, and says why', async () => {
    await see(X_AUDIO);
    expect(await rows()).toMatchObject([
      { kind: 'master', variants: [], audioUrl: X_AUDIO, supported: false, unsupportedReason: 'No video detected yet' },
    ]);
  });

  it('collects renditions into one row, tallest first', async () => {
    await see(X_AUDIO, X_360);
    const [row] = await rows();
    expect(row).toMatchObject({ supported: true, variants: [{ url: X_360 }] });
    expect(row.unsupportedReason).toBeUndefined(); // the reason goes with the first video
    await see(X_720);
    expect(await rows()).toMatchObject([
      {
        audioUrl: X_AUDIO,
        durationSec: 8,
        supported: true,
        variants: [
          { url: X_720, resolution: '1280x720', height: 720 },
          { url: X_360, resolution: '640x360', height: 360 },
        ],
      },
    ]);
  });

  it('takes the audio rendition after the video', async () => {
    await see(X_360, X_AUDIO);
    expect(await rows()).toMatchObject([{ audioUrl: X_AUDIO, variants: [{ url: X_360 }] }]);
  });

  it('keeps a live group not downloadable as video renditions arrive', async () => {
    responses.set(X_AUDIO, media({ end: false }));
    await see(X_AUDIO, X_360);
    expect(await rows()).toMatchObject([{ supported: false, unsupportedReason: 'Live stream' }]);
  });

  it('replaces the synthesized variants with those of a real master', async () => {
    await see(X_AUDIO, X_1080, X_360, X_MASTER);
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row.manifestUrl).toBe(X_MASTER);
    expect(row.variants).toMatchObject([
      { url: X_720, bandwidth: 2500000, audioUrl: X_AUDIO },
      { url: X_360, bandwidth: 800000, audioUrl: X_AUDIO },
    ]);
  });

  it('ignores a loose rendition the master already lists', async () => {
    await see(X_MASTER);
    const before = await rows();
    await see(X_360, X_AUDIO);
    expect(await rows()).toEqual(before);
  });

  it("keeps the user's name when a real master replaces the renditions", async () => {
    await see(X_360);
    const [row] = await rows();
    await patchDetection(1, row.id, { customName: 'mine' });
    await see(X_MASTER);
    expect(await rows()).toMatchObject([{ manifestUrl: X_MASTER, customName: 'mine' }]);
  });

  it('keeps a cleared row cleared when a real master replaces the renditions', async () => {
    await see(X_360);
    await patchDetection(1, (await rows())[0].id, { clearedAt: 1_000 });
    await see(X_MASTER);
    expect(await rows()).toMatchObject([{ manifestUrl: X_MASTER, clearedAt: 1_000 }]);
  });

  // detectedAt orders the list.
  it('keeps the time the row was first listed when a real master replaces the renditions', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);
    await see(X_360);
    vi.setSystemTime(2_000);
    await see(X_MASTER);
    expect(await rows()).toMatchObject([{ manifestUrl: X_MASTER, detectedAt: 1_000 }]);
  });

  it('does not fetch again a rendition the group already holds', async () => {
    await see(X_AUDIO);
    await see(X_AUDIO); // held as the group's audio
    expect(fetched()).toEqual([X_AUDIO]);
    await see(X_360, X_720);
    requests.length = 0;
    await see(X_AUDIO, X_360, X_720);
    expect(fetched()).toEqual([]);
  });

  it("does not fetch the group's master, or what it lists, again", async () => {
    await see(X_360, X_MASTER); // a synthesized group still takes its master
    expect(await rows()).toMatchObject([{ manifestUrl: X_MASTER }]);
    requests.length = 0;
    await see(X_MASTER, X_720, X_360, X_AUDIO);
    expect(fetched()).toEqual([]);
  });

  it('keeps one row when renditions are classified at once', async () => {
    await Promise.all([X_AUDIO, X_360, X_720, X_360].map((url) => classifyHls(candidate(url))));
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row.audioUrl).toBe(X_AUDIO);
    expect(row.variants.map((v) => v.url)).toEqual([X_720, X_360]);
  });
});

// --- DASH ------------------------------------------------------------------

const MPD = 'https://cdn.example/d/manifest.mpd';
const template = '<SegmentTemplate initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s" duration="4"/>';
const mpdText = (type = 'static') =>
  [
    `<MPD type="${type}" mediaPresentationDuration="PT10S"><Period>`,
    '<AdaptationSet mimeType="video/mp4">',
    `<Representation id="v0" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e">${template}</Representation>`,
    `<Representation id="v1" bandwidth="2000000" width="1280" height="720">${template}</Representation>`,
    '</AdaptationSet>',
    `<AdaptationSet mimeType="audio/mp4"><Representation id="a0" bandwidth="128000">${template}</Representation></AdaptationSet>`,
    '</Period></MPD>',
  ].join('');

describe('DASH', () => {
  it('lists the video representations of a supported MPD', async () => {
    responses.set(MPD, mpdText());
    await classifyDash(candidate(MPD));
    await classifyDash(candidate(MPD));
    expect(await rows()).toMatchObject([
      {
        kind: 'dash',
        durationSec: 10,
        encryption: 'none',
        live: false,
        supported: true,
        variants: [
          { url: MPD, repId: 'v1', bandwidth: 2000000, resolution: '1280x720', height: 720 },
          { url: MPD, repId: 'v0', bandwidth: 800000, resolution: '640x360', codecs: 'avc1.4d401e' },
        ],
      },
    ]);
    expect(await rows()).toHaveLength(1);
    expect(fetched()).toEqual([MPD]);
  });

  it("lists an unsupported MPD with the parser's reason", async () => {
    responses.set(MPD, mpdText('dynamic'));
    await classifyDash(candidate(MPD));
    expect(await rows()).toMatchObject([{ live: true, supported: false, unsupportedReason: 'Live stream' }]);
  });

  it('stores nothing for a response that is not an MPD', async () => {
    responses.set(MPD, '<!doctype html>');
    await classifyDash(candidate(MPD));
    expect(await rows()).toEqual([]);
  });
});

// --- direct file -----------------------------------------------------------

describe('direct file', () => {
  it('lists a file once, with its size, without fetching it', async () => {
    const url = 'https://cdn.example/f.mp4';
    await classifyFile({ ...candidate(url), contentLength: 1234 });
    await classifyFile({ ...candidate(url), contentLength: 1234 });
    expect(await rows()).toMatchObject([
      { kind: 'file', bytes: 1234, variants: [{ url, bandwidth: 0 }], supported: true },
    ]);
    expect(await rows()).toHaveLength(1);
    expect(requests).toEqual([]);
  });
});

// --- the manifest request --------------------------------------------------

describe('manifest request', () => {
  const headers = {
    referer: 'https://page.example/',
    authorization: 'Bearer t',
    authorizationOrigin: 'https://cdn.example',
  };

  it("goes out like the page's: its Referer, Authorization and cookies", async () => {
    responses.set(LOW, media());
    await classifyHls(candidate(LOW, headers));

    expect(requests).toHaveLength(1);
    const [{ init, rules }] = requests;
    expect(init).toEqual({ headers: { Authorization: 'Bearer t' }, credentials: 'include' });
    expect(rules).toHaveLength(1);
    expect(rules[0].condition.urlFilter).toBe(LOW);
    expect(rules[0].action.requestHeaders).toEqual([
      { header: 'referer', operation: 'set', value: 'https://page.example/' },
    ]);
    expect(browser.rules()).toEqual([]);
  });

  it('keeps Authorization from a variant on another origin', async () => {
    const elsewhere = 'https://other.example/720/index.m3u8';
    responses.set(MASTER, ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720', elsewhere].join('\n'));
    responses.set(elsewhere, media());
    await classifyHls(candidate(MASTER, headers));

    expect(requests.map((r) => [r.url, r.init?.headers])).toEqual([
      [MASTER, { Authorization: 'Bearer t' }],
      [elsewhere, {}],
    ]);
  });

  it('removes the Referer rule when the request fails', async () => {
    responses.set(MPD, new TypeError('Failed to fetch'));
    await classifyDash(candidate(MPD, headers));
    expect(requests[0].rules).toHaveLength(1);
    expect(browser.rules()).toEqual([]);
  });

  it('sends the page as the Referer and no Authorization when the page sent neither', async () => {
    responses.set(LOW, media());
    await classifyHls(candidate(LOW));
    expect(requests[0].rules.map((r) => r.action.requestHeaders?.[0].value)).toEqual(['https://page.example/watch']);
    expect(requests[0].init).toEqual({ headers: {}, credentials: 'include' });
  });
});
