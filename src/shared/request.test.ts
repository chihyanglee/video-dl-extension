import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeBrowser } from '../testing/fakeBrowser';
import {
  addRefererRule,
  hlsXhrSetup,
  pageFetch,
  refererFor,
  removeRefererRule,
  withRefererRule,
  type Scope,
} from './request';

let browser: ReturnType<typeof installFakeBrowser>;

beforeEach(() => {
  browser = installFakeBrowser();
});

afterEach(() => vi.unstubAllGlobals());

const URL_ = 'https://cdn.example/v/index.m3u8';
const page = { headers: {}, pageUrl: 'https://page.example/watch' };
const captured = {
  ...page,
  headers: { referer: 'https://player.example/', authorization: 'Bearer t', authorizationOrigin: 'https://cdn.example' },
};
const ELSEWHERE = 'https://other.example/v/seg0.ts';

const referers = () => browser.rules().map((r) => r.action.requestHeaders?.[0].value);

describe('refererFor', () => {
  it('is the captured one, else the page, else nothing', () => {
    expect(refererFor(captured)).toBe('https://player.example/');
    expect(refererFor(page)).toBe('https://page.example/watch');
    expect(refererFor({ headers: {} })).toBeUndefined();
    expect(refererFor({ headers: {}, pageUrl: '' })).toBeUndefined();
    expect(refererFor({ headers: {}, pageUrl: 'null' })).toBeUndefined(); // an opaque frame's initiator
  });
});

describe('Referer rule', () => {
  it.each<[Scope, string]>([
    ['url', URL_],
    ['host', '||cdn.example'],
  ])('covers the %s', async (scope, filter) => {
    const id = await addRefererRule(URL_, scope, captured);
    expect(browser.rules()).toMatchObject([{ id, condition: { urlFilter: filter } }]);
    expect(referers()).toEqual(['https://player.example/']);
    await removeRefererRule(id);
    expect(browser.rules()).toEqual([]);
  });

  it('takes the id it is given', async () => {
    expect(await addRefererRule(URL_, 'url', page, 7)).toBe(7);
    expect(browser.rules()).toMatchObject([{ id: 7 }]);
  });

  it('is not made without a Referer', async () => {
    expect(await addRefererRule(URL_, 'host', { headers: {} })).toBeUndefined();
    expect(browser.rules()).toEqual([]);
    await removeRefererRule(undefined);
  });

  it('lasts as long as the function it wraps', async () => {
    expect(await withRefererRule(URL_, 'url', page, async () => referers())).toEqual(['https://page.example/watch']);
    expect(browser.rules()).toEqual([]);
  });

  it('is removed when the function throws', async () => {
    const failing = async () => {
      expect(browser.rules()).toHaveLength(1);
      throw new Error('boom');
    };
    await expect(withRefererRule(URL_, 'url', page, failing)).rejects.toThrow('boom');
    expect(browser.rules()).toEqual([]);
  });

  it('runs the function all the same without a Referer', async () => {
    expect(await withRefererRule(URL_, 'url', { headers: {} }, async () => browser.rules().length)).toBe(0);
  });
});

describe('pageFetch', () => {
  it('sends cookies and Authorization and keeps the rest of init', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(''));
    vi.stubGlobal('fetch', fetchMock);
    const { signal } = new AbortController();
    await pageFetch(URL_, captured, { headers: { Range: 'bytes=0-1' }, signal });
    expect(fetchMock).toHaveBeenCalledWith(URL_, {
      credentials: 'include',
      headers: { Range: 'bytes=0-1', Authorization: 'Bearer t' },
      signal,
    });
  });

  it('keeps Authorization from every origin but the one the page sent it to', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(''));
    vi.stubGlobal('fetch', fetchMock);
    const { authorizationOrigin: _, ...unbound } = captured.headers;
    await pageFetch(ELSEWHERE, captured);
    await pageFetch('http://cdn.example/v/index.m3u8', captured); // another scheme is another origin
    await pageFetch(URL_, { ...captured, headers: unbound }); // captured before origins were recorded
    for (const [, init] of fetchMock.mock.calls) expect(init).toEqual({ credentials: 'include', headers: {} });
  });
});

describe('hlsXhrSetup', () => {
  const xhr = () => ({ withCredentials: false, setRequestHeader: vi.fn() });

  it('sends cookies and Authorization', () => {
    const x = xhr();
    hlsXhrSetup(captured)(x as unknown as XMLHttpRequest, URL_);
    expect(x.withCredentials).toBe(true);
    expect(x.setRequestHeader.mock.calls).toEqual([['Authorization', 'Bearer t']]);
  });

  it('sends cookies but no Authorization to another origin', () => {
    const x = xhr();
    hlsXhrSetup(captured)(x as unknown as XMLHttpRequest, ELSEWHERE);
    expect(x.withCredentials).toBe(true);
    expect(x.setRequestHeader).not.toHaveBeenCalled();
  });

  it('sets no header the page did not send', () => {
    const x = xhr();
    hlsXhrSetup(page)(x as unknown as XMLHttpRequest, URL_);
    expect(x.setRequestHeader).not.toHaveBeenCalled();
  });
});
