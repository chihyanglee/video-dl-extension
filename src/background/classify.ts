import { hashId } from '../shared/hash';
import { isMaster, parseMaster, parseMedia, type MediaPlaylist } from '../shared/m3u8';
import { parseMpd } from '../shared/mpd';
import { pageFetch, withRefererRule, type PageAccess } from '../shared/request';
import type { CapturedHeaders, Detection, Variant } from '../shared/types';
import { getDetections, mutateDetections } from './store';

// Turns a candidate request (found by detect.ts) into a stored Detection:
// re-fetch the manifest, parse it, decide whether we can download it. One
// classify* function per kind of source; each ends in a single atomic
// mutateDetections() that also does the de-duplication.

/** A request the detector flagged as probably media, with what we know about it. */
export interface Candidate {
  url: string;
  tabId: number;
  pageUrl: string;
  headers: CapturedHeaders; // the page's own request headers, replayed when we re-fetch
  contentLength?: number;
}

type DetectionFields = Pick<Detection, 'kind' | 'variants' | 'encryption' | 'live'> &
  Partial<Pick<Detection, 'durationSec' | 'bytes'>>;

/** Live and DRM streams are listed but not downloaded. */
const liveOrDrm = (d: Pick<Detection, 'live' | 'encryption'>): string | undefined =>
  d.live ? 'Live stream' : d.encryption === 'unsupported-drm' ? 'DRM-protected' : undefined;

/** Build a Detection. It is downloadable unless there is an `unsupportedReason`
 *  (default: `liveOrDrm`). */
async function newDetection(
  c: Candidate,
  id: string,
  fields: DetectionFields,
  unsupportedReason: string | undefined = liveOrDrm(fields),
): Promise<Detection> {
  return {
    id,
    tabId: c.tabId,
    manifestUrl: c.url,
    pageUrl: c.pageUrl,
    pageTitle: await tabTitle(c.tabId),
    ...fields,
    supported: !unsupportedReason,
    unsupportedReason,
    headers: c.headers,
    detectedAt: Date.now(),
  };
}

async function tabTitle(tabId: number): Promise<string> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.title || tab.url || 'video';
  } catch {
    return 'video';
  }
}

/** Cheap early-out so a manifest the player re-requests isn't re-fetched. The
 *  authoritative de-dup still happens inside each mutateDetections(). */
async function isKnown(tabId: number, id: string): Promise<boolean> {
  return (await getDetections(tabId)).some((d) => d.id === id);
}

/** The same early-out for an X/Twitter group, which is stored under the group's
 *  id rather than this URL's: is the URL already part of it? A real master for a
 *  synthesized group isn't, so it is still fetched. */
async function groupHolds(tabId: number, gid: string, url: string): Promise<boolean> {
  return (await getDetections(tabId)).some(
    (d) => d.id === gid && (d.manifestUrl === url || d.audioUrl === url || belongsToMaster(d, url)),
  );
}

/**
 * Re-fetch a manifest the way the page did: cookies, Authorization, and the
 * page's Referer forced for real (shared/request.ts) — without it,
 * hotlink-protected CDNs 403 and the stream is never detected. Undefined when
 * it can't be fetched (transient / blocked): the candidate is skipped silently.
 */
async function fetchManifest(url: string, access: PageAccess): Promise<string | undefined> {
  try {
    const res = await withRefererRule(url, 'url', access, () => pageFetch(url, access));
    return res.ok ? await res.text() : undefined;
  } catch {
    return undefined;
  }
}

// --- HLS ------------------------------------------------------------------

export async function classifyHls(c: Candidate): Promise<void> {
  const group = amplifyGroupId(c.url);
  const id = hashId(group ?? c.url);
  if (group ? await groupHolds(c.tabId, id, c.url) : await isKnown(c.tabId, id)) return;
  const text = await fetchManifest(c.url, c);
  if (!text?.includes('#EXTM3U')) return; // not a real playlist

  // Demuxed providers (X/Twitter amplify) expose per-rendition video + audio
  // playlists and often don't surface a master. Collapse everything sharing a
  // video id into one detection so it's a single row with a quality picker and
  // a muxable audio track.
  if (group) return classifyGrouped(c, id, text);

  if (isMaster(text)) {
    const master = await masterDetection(c, id, text);
    if (!master) return;
    await mutateDetections(c.tabId, (list) => {
      if (list.some((d) => d.id === id)) return null;
      // Its variant/audio playlists may have been seen first and listed as
      // rows of their own; one video = one row, so fold them into the master.
      const folded = (d: Detection) => d.kind === 'media' && belongsToMaster(master, d.manifestUrl);
      // A name the user gave one of them was a name for this video (the first, if several).
      const customName = list.find((d) => folded(d) && d.customName)?.customName;
      return [...list.filter((d) => !folded(d)), { ...master, customName }];
    });
    return;
  }

  const media = parseMedia(text, c.url);
  // Demuxed providers expose audio-only rendition playlists. They aren't a
  // downloadable video on their own, so drop them from the list.
  if (isAudioOnlyHls(c.url, media)) return;
  const detection = await newDetection(c, id, {
    kind: 'media',
    variants: [{ url: c.url, bandwidth: 0 }],
    durationSec: media.durationSec,
    encryption: media.encryption,
    live: !media.endlist,
  });
  await mutateDetections(c.tabId, (list) =>
    // Skip a duplicate, and a sub-playlist of a master we already list.
    list.some((d) => d.id === id || (d.kind === 'master' && belongsToMaster(d, c.url)))
      ? null
      : [...list, detection],
  );
}

/** Detection for a master playlist, or undefined if it lists no variants. */
async function masterDetection(c: Candidate, id: string, text: string): Promise<Detection | undefined> {
  const { variants } = parseMaster(text, c.url);
  if (!variants.length) return undefined;
  // Probe the top variant to learn duration / encryption / live (one cheap fetch).
  const probeText = await fetchManifest(variants[0].url, c);
  const probe = probeText?.includes('#EXTM3U') ? parseMedia(probeText, variants[0].url) : undefined;
  return newDetection(c, id, {
    kind: 'master',
    variants,
    durationSec: probe?.durationSec,
    encryption: probe?.encryption ?? 'none',
    live: probe ? !probe.endlist : false,
  });
}

/** True if `url` is one of the master detection's variant or audio playlists. */
function belongsToMaster(master: Detection, url: string): boolean {
  return master.variants.some((v) => v.url === url || v.audioUrl === url);
}

/**
 * Heuristic: is this HLS media playlist an audio-only rendition? Demuxed
 * providers route audio under an `/aud/` or `/mp4a/` path (e.g. X/Twitter
 * `…/pl/mp4a/128000/…` with `…/aud/mp4a/…` segments). Muxed playlists hit
 * neither, so this won't misflag normal HLS.
 */
function isAudioOnlyHls(manifestUrl: string, media: MediaPlaylist): boolean {
  const sample = `${manifestUrl} ${media.initSegment?.url ?? ''} ${media.segments[0]?.url ?? ''}`;
  return /\/aud\/|\/mp4a\//i.test(sample);
}

// --- HLS: X/Twitter loose renditions --------------------------------------

/** Canonical group prefix for X/Twitter demuxed media, or null. */
function amplifyGroupId(url: string): string | null {
  const m = url.match(/^(https?:\/\/[^/]+\/(?:amplify_video|tweet_video)\/\d+)\//);
  return m ? m[1] : null;
}

/** A group is not downloadable before it has a video rendition. The row shows
 *  the reason, so `supported` is never decided apart from it. */
const groupReason = (g: Pick<Detection, 'live' | 'encryption' | 'variants'>): string | undefined =>
  liveOrDrm(g) ?? (g.variants.length ? undefined : 'No video detected yet');

/**
 * Merge a loose X/Twitter rendition playlist into one per-video detection
 * (id `gid`). Video renditions become quality variants; the audio rendition is
 * stored as the group's `audioUrl` (muxed in at download). A real master, if
 * observed, overwrites the synthesized variants authoritatively.
 */
async function classifyGrouped(c: Candidate, gid: string, text: string): Promise<void> {
  if (isMaster(text)) {
    const master = await masterDetection(c, gid, text);
    if (!master) return;
    await mutateDetections(c.tabId, (list) => {
      const cur = list.find((d) => d.id === gid);
      if (!cur) return [...list, master];
      // The same row, now described by its master: the user's name stays, and so
      // do its place in the list (detectedAt) and a "clear list" it is waiting out.
      const { customName, detectedAt, clearedAt } = cur;
      const next = { ...master, customName, detectedAt, clearedAt };
      return list.map((d) => (d.id === gid ? next : d));
    });
    return;
  }

  const isAudio = /\/mp4a\/|\/aud\//i.test(c.url);
  const res = c.url.match(/\/(\d+)x(\d+)\//);
  const variant: Variant = {
    url: c.url,
    bandwidth: 0,
    resolution: res ? `${res[1]}x${res[2]}` : undefined,
    height: res ? Number(res[2]) : undefined,
  };
  const media = parseMedia(text, c.url);
  const fields: DetectionFields = {
    kind: 'master',
    variants: isAudio ? [] : [variant],
    durationSec: media.durationSec,
    encryption: media.encryption,
    live: !media.endlist,
  };
  // Built before the lock (it awaits); only used if this is the group's first rendition.
  const first = await newDetection(c, gid, fields, groupReason(fields));
  if (isAudio) first.audioUrl = c.url;

  await mutateDetections(c.tabId, (list) => {
    const cur = list.find((d) => d.id === gid);
    if (!cur) return [...list, first];
    // A real master is authoritative — once we have one, ignore its loose subs.
    if (cur.variants.length && belongsToMaster(cur, c.url)) return null;
    const replace = (next: Detection) => list.map((d) => (d.id === gid ? next : d));
    if (isAudio) {
      return cur.audioUrl ? null : replace({ ...cur, audioUrl: c.url });
    }
    const variants = [...cur.variants, variant].sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
    const unsupportedReason = groupReason({ ...cur, variants });
    return replace({ ...cur, variants, supported: !unsupportedReason, unsupportedReason });
  });
}

// --- DASH -----------------------------------------------------------------

export async function classifyDash(c: Candidate): Promise<void> {
  const id = hashId(c.url);
  if (await isKnown(c.tabId, id)) return;
  const text = await fetchManifest(c.url, c);
  if (!text?.includes('<MPD')) return;

  const mpd = parseMpd(text, c.url);
  const variants: Variant[] = mpd.video.map((r) => ({
    url: c.url, // segments are resolved from the MPD at download time
    bandwidth: r.bandwidth,
    resolution: r.width && r.height ? `${r.width}x${r.height}` : undefined,
    height: r.height,
    codecs: r.codecs,
    repId: r.id,
  }));
  const detection = await newDetection(
    c,
    id,
    {
      kind: 'dash',
      variants,
      durationSec: mpd.durationSec || undefined,
      encryption: 'none',
      live: mpd.type === 'dynamic',
    },
    mpd.supported ? undefined : (mpd.reason ?? 'Unsupported DASH'),
  );
  await addIfNew(detection);
}

// --- Direct file ----------------------------------------------------------

/** No fetch needed: everything we show comes from the response headers. */
export async function classifyFile(c: Candidate): Promise<void> {
  const id = hashId(c.url);
  if (await isKnown(c.tabId, id)) return;
  await addIfNew(
    await newDetection(c, id, {
      kind: 'file',
      variants: [{ url: c.url, bandwidth: 0 }],
      bytes: c.contentLength,
      encryption: 'none',
      live: false,
    }),
  );
}

function addIfNew(detection: Detection): Promise<boolean> {
  return mutateDetections(detection.tabId, (list) =>
    list.some((d) => d.id === detection.id) ? null : [...list, detection],
  );
}
