import { describe, expect, it } from 'vitest';
import type { Detection, Variant } from '../shared/types';
import { baseName, outExtension, planJob } from './plan';

const det = (extra: Partial<Detection> = {}): Detection => ({
  id: 'd',
  tabId: 1,
  manifestUrl: 'https://cdn.example/v/index.m3u8',
  pageUrl: 'https://site.example/watch',
  pageTitle: 'A page',
  kind: 'master',
  variants: [],
  encryption: 'none',
  live: false,
  supported: true,
  headers: {},
  detectedAt: 0,
  ...extra,
});

describe('baseName', () => {
  it.each<[string, Partial<Detection>, string]>([
    ['the user’s name', { customName: 'mine' }, 'mine'],
    ['the page title', {}, 'A page'],
    ['illegal characters in a title', { pageTitle: 'a/b\\c: d*e?f"g<h>i|j' }, 'a_b_c_ d_e_f_g_h_i_j'],
    ['illegal characters in a custom name', { customName: 'S01/E02' }, 'S01_E02'],
    ['a run of illegal characters', { pageTitle: 'a //: b' }, 'a _ b'],
    ['runs of whitespace', { pageTitle: '  a \t\n  b  ' }, 'a b'],
    ['over 120 characters', { pageTitle: 'x'.repeat(130) }, 'x'.repeat(120)],
    ['an empty title', { pageTitle: '' }, 'cdn.example'],
    ['a blank title', { pageTitle: '   ' }, 'cdn.example'],
    ['an empty custom name', { customName: '' }, 'A page'],
    ['no hostname', { pageTitle: '', manifestUrl: 'data:video/mp4,x' }, 'video'],
    ['no URL at all', { pageTitle: '', manifestUrl: 'nonsense' }, 'video'],
  ])('%s', (_, extra, expected) => {
    expect(baseName(det(extra))).toBe(expected);
  });
});

describe('outExtension', () => {
  it.each<[Detection['kind'], string, string]>([
    ['master', 'https://a/index.m3u8', 'mp4'],
    ['media', 'https://a/clip.webm', 'mp4'],
    ['dash', 'https://a/manifest.mpd', 'mp4'],
    ['file', 'https://a/clip.WEBM?t=1', 'webm'],
    ['file', 'https://a/clip.mov', 'mov'],
    ['file', 'https://a/get?id=1', 'mp4'],
  ])('%s %s', (kind, manifestUrl, expected) => {
    expect(outExtension({ kind, manifestUrl })).toBe(expected);
  });
});

describe('planJob', () => {
  const variant: Variant = { url: 'https://cdn.example/720.m3u8', bandwidth: 1 };

  it.each<[string, Partial<Detection>, Variant | undefined, object]>([
    [
      'HLS: the variant and its own audio',
      { audioUrl: 'https://cdn.example/group.m3u8' },
      { ...variant, audioUrl: 'https://cdn.example/audio.m3u8' },
      {
        source: { type: 'hls', mediaPlaylistUrl: variant.url, audioPlaylistUrl: 'https://cdn.example/audio.m3u8' },
      },
    ],
    [
      'HLS: audio from the detection',
      { audioUrl: 'https://cdn.example/group.m3u8' },
      variant,
      {
        source: { type: 'hls', mediaPlaylistUrl: variant.url, audioPlaylistUrl: 'https://cdn.example/group.m3u8' },
      },
    ],
    [
      'HLS: no variant',
      { kind: 'media' },
      undefined,
      { source: { type: 'hls', mediaPlaylistUrl: 'https://cdn.example/v/index.m3u8' } },
    ],
    [
      'DASH: the representation id',
      { kind: 'dash', manifestUrl: 'https://cdn.example/m.mpd' },
      { ...variant, repId: 'v1' },
      { source: { type: 'dash', mpdUrl: 'https://cdn.example/m.mpd', videoRepId: 'v1' } },
    ],
    [
      'HLS: the captured Referer and Authorization',
      { kind: 'media', headers: { referer: 'https://player.example/', authorization: 'Bearer t' } },
      undefined,
      {
        source: { type: 'hls', mediaPlaylistUrl: 'https://cdn.example/v/index.m3u8' },
        headers: { referer: 'https://player.example/', authorization: 'Bearer t' },
      },
    ],
    [
      'file: the captured Referer',
      { kind: 'file', manifestUrl: 'https://cdn.example/c.webm', headers: { referer: 'https://player.example/' } },
      undefined,
      {
        source: { type: 'file', url: 'https://cdn.example/c.webm' },
        headers: { referer: 'https://player.example/' },
        filename: 'A page.webm',
      },
    ],
    [
      'file: the page as the Referer',
      { kind: 'file', manifestUrl: 'https://cdn.example/c.mp4', headers: { authorization: 'Bearer t' } },
      undefined,
      {
        source: { type: 'file', url: 'https://cdn.example/c.mp4' },
        headers: { authorization: 'Bearer t', referer: 'https://site.example/watch' },
      },
    ],
  ])('%s', (_, extra, chosen, expected) => {
    expect(planJob(det(extra), chosen, 'j')).toEqual({
      jobId: 'j',
      detectionId: 'd',
      headers: { referer: 'https://site.example/watch' }, // the page stands in
      filename: 'A page.mp4',
      ...expected,
    });
  });
});
