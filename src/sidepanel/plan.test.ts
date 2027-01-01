import { describe, expect, it } from 'vitest';
import type { Detection, Variant } from '../shared/types';
import { baseName, named, namesInFlight, outExtension, pickedVariant, planJob, variantKey, withTypedNames } from './plan';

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

describe('named', () => {
  it.each<[string, Partial<Detection>, string, string | undefined]>([
    ['a new name', {}, 'mine', 'mine'],
    ['a new name, made safe', {}, ' S01/E02 ', 'S01_E02'],
    ['another name than the one it has', { customName: 'mine' }, 'yours', 'yours'],
    ['nothing: the name it had stays', { customName: 'mine' }, '   ', 'mine'],
  ])('%s', (_, extra, typed, expected) => {
    expect(named(det(extra), typed).customName).toBe(expected);
  });

  it('is the detection itself when the name typed is the one it has', () => {
    const mine = det({ customName: 'mine' });
    expect(named(mine, 'mine')).toBe(mine);
    expect(named(mine, ' mine ')).toBe(mine);
    const untitled = det();
    expect(named(untitled, 'A page')).toBe(untitled);
    expect(named(untitled, '')).toBe(untitled);
  });

  // A title cut at the length limit may end in a space, which typing could not produce.
  it('leaves alone a name that was not touched', () => {
    const cut = det({ pageTitle: `${'x'.repeat(119)} y` });
    expect(named(cut, baseName(cut))).toBe(cut);
  });

  it('names the job before the store has the rename', () => {
    expect(planJob(named(det(), 'mine'), undefined, 'j').filename).toBe('mine.mp4');
  });
});

describe('pickedVariant', () => {
  const rendition = (url: string, extra: Partial<Variant> = {}): Variant => ({ url, bandwidth: 0, ...extra });
  const low = rendition('https://cdn.example/480.m3u8', { height: 480 });
  const high = rendition('https://cdn.example/720.m3u8', { height: 720 });

  it('is the same rendition wherever it is in the list', () => {
    const key = variantKey(low);
    expect(pickedVariant([low], key)).toBe(low);
    expect(pickedVariant([high, low], key)).toBe(low); // a higher one was listed since
  });

  it('is nothing when nothing was picked, or the rendition is gone', () => {
    expect(pickedVariant([high, low], undefined)).toBeUndefined();
    expect(pickedVariant([high], variantKey(low))).toBeUndefined();
  });

  it('tells DASH representations apart, which share the manifest URL', () => {
    const a = rendition('https://cdn.example/m.mpd', { repId: 'v1' });
    const b = rendition('https://cdn.example/m.mpd', { repId: 'v2' });
    expect(pickedVariant([a, b], variantKey(b))).toBe(b);
  });

  it('tells apart one playlist listed with two audio tracks', () => {
    const stereo = rendition('https://cdn.example/720.m3u8', { audioUrl: 'https://cdn.example/stereo.m3u8' });
    const surround = rendition('https://cdn.example/720.m3u8', { audioUrl: 'https://cdn.example/surround.m3u8' });
    expect(pickedVariant([stereo, surround], variantKey(surround))).toBe(surround);
  });
});

describe('names typed before the store has them', () => {
  const a = det({ id: 'a' });
  const b = det({ id: 'b', customName: 'old' });

  it('shows a typed name over what is stored', () => {
    expect(withTypedNames([a, b], { b: 'new' })).toEqual([a, { ...b, customName: 'new' }]);
  });

  it('leaves the other rows as they are', () => {
    expect(withTypedNames([a, b], { b: 'new' })[0]).toBe(a);
    const stored = [a, b];
    expect(withTypedNames(stored, {})).toBe(stored);
  });

  it('keeps a name until the store has it', () => {
    const typed = { b: 'new' };
    expect(namesInFlight([a, b], typed)).toBe(typed);
    expect(namesInFlight([a, { ...b, customName: 'new' }], typed)).toEqual({});
  });

  it('keeps the latest name while an earlier rename arrives', () => {
    expect(namesInFlight([{ ...b, customName: 'first' }], { b: 'second' })).toEqual({ b: 'second' });
  });

  it('forgets the name of a row the list no longer has', () => {
    expect(namesInFlight([a], { b: 'new' })).toEqual({});
  });
});
