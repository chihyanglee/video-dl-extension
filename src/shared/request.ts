import type { CapturedHeaders, Detection } from './types';

// How extension contexts re-request a page's media.
//
// fetch() silently drops the forbidden Referer / Cookie / Origin / User-Agent
// headers. Cookies ride on `credentials: 'include'`; Authorization is allowed
// and comes from `authHeaders`; Referer — which hotlink-protected CDNs (e.g.
// phncdn) check, answering 403 without it — has to be rewritten at the network
// layer with a declarativeNetRequest session rule.

/** `urlFilter` matching every URL on `url`'s host (and its subdomains). */
export const hostFilter = (url: string): string => `||${new URL(url).hostname}`;

/** The Referer the side panel sends for a detection's media: the page's own,
 *  or failing that the page's origin. */
export const refererFor = (d: Pick<Detection, 'headers' | 'pageUrl'>): string =>
  d.headers.referer ?? d.pageUrl;

/** The captured headers fetch() is allowed to send. */
export function authHeaders(h: CapturedHeaders): Record<string, string> {
  return h.authorization ? { Authorization: h.authorization } : {};
}

// Session rules are shared by every extension context and outlive the service
// worker, so ids are random, not counted: a counter that restarts at the same
// base would overwrite a rule another context (or an earlier worker) still uses.
const randomRuleId = (): number => 1 + Math.floor(Math.random() * 0x7ffffffe);

// Rules this context has installed and not yet removed. A page that goes away
// mid-request (the side panel closing during a thumbnail) can't run its
// cleanup, and its rules would stay for the rest of the browser session.
const installed = new Set<number>();
// (`?.`: no such function under vitest.)
globalThis.addEventListener?.('pagehide', () => {
  if (installed.size) {
    void chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [...installed] });
  }
});

/**
 * Force `Referer: <referer>` on this extension's own requests whose URL matches
 * `urlFilter` (declarativeNetRequest syntax: a plain string is a substring
 * match; see `hostFilter` for a whole host). Lives until `removeRefererRule(id)`.
 * Pass `id` when the remover won't have the returned value at hand.
 */
export async function addRefererRule(
  urlFilter: string,
  referer: string,
  id: number = randomRuleId(),
): Promise<number> {
  installed.add(id);
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'referer', operation: 'set', value: referer }],
        },
        condition: {
          urlFilter,
          // fetch()/XHR are xmlhttprequest; <video> loads are media.
          resourceTypes: ['xmlhttprequest', 'media', 'other'],
          // Only requests made by the extension itself — never the page's own.
          initiatorDomains: [chrome.runtime.id],
        },
      } as chrome.declarativeNetRequest.Rule,
    ],
  });
  return id;
}

export async function removeRefererRule(id: number): Promise<void> {
  installed.delete(id);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => void 0);
}

/** Run `fn` with the Referer rule in place; no rule when `referer` is unknown. */
export async function withRefererRule<T>(
  urlFilter: string,
  referer: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!referer) return fn();
  const id = await addRefererRule(urlFilter, referer);
  try {
    return await fn();
  } finally {
    await removeRefererRule(id);
  }
}
