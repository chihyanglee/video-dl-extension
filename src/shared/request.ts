import type { CapturedHeaders } from './types';

// How extension contexts re-request a page's media "the way the page did". The
// whole policy is here; a caller only says whose media it is and, for a rule,
// whether it covers one URL or the host.
//
// fetch() silently drops the forbidden Referer / Cookie / Origin / User-Agent
// headers. Cookies ride on `credentials: 'include'`; Authorization is allowed
// and sent wherever a header can be set (a <video> element can't), but only to
// the origin the page sent it to; Referer —
// which hotlink-protected CDNs (e.g. phncdn) check, answering 403 without it —
// has to be rewritten at the network layer with a declarativeNetRequest session
// rule.

/** Whose media: a Detection, a classify Candidate, or a job's headers. */
export type PageAccess = { headers: CapturedHeaders; pageUrl?: string };

/** What a Referer rule covers: that one URL, or every URL on its host (and the
 *  host's subdomains). */
export type Scope = 'url' | 'host';

/** The Referer for a page's media: the captured one, or failing that the page.
 *  Only an http(s) page counts: an opaque frame's initiator is the string "null". */
export const refererFor = ({ headers, pageUrl }: PageAccess): string | undefined =>
  headers.referer || (pageUrl && /^https?:/i.test(pageUrl) ? pageUrl : undefined);

/** The captured headers a script is allowed to set itself, for a request to
 *  `url`. Authorization goes back to the origin the page sent it to and nowhere
 *  else: a stream's segments and keys are often on another host (a CDN), which
 *  must not be handed the page's token. */
function authHeaders({ authorization, authorizationOrigin }: CapturedHeaders, url: string): Record<string, string> {
  if (!authorization || !authorizationOrigin) return {};
  try {
    return new URL(url).origin === authorizationOrigin ? { Authorization: authorization } : {};
  } catch {
    return {};
  }
}

/** fetch() with the page's cookies and Authorization, on top of `init`. */
export function pageFetch(
  url: string,
  access: PageAccess,
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { ...init.headers, ...authHeaders(access.headers, url) },
    credentials: 'include',
  });
}

/** The same two for hls.js. Setting a header throws until the XHR is open;
 *  hls.js then opens it and calls this again. */
export const hlsXhrSetup =
  (access: PageAccess) =>
  (xhr: XMLHttpRequest, url: string): void => {
    xhr.withCredentials = true;
    for (const [name, value] of Object.entries(authHeaders(access.headers, url))) {
      xhr.setRequestHeader(name, value);
    }
  };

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
 * Force the page's Referer on this extension's own requests for `url` (or its
 * host). Lives until `removeRefererRule(id)`; with no Referer to send there is
 * no rule and no id. Pass `id` when the remover won't have the returned value
 * at hand.
 */
export async function addRefererRule(
  url: string,
  scope: Scope,
  access: PageAccess,
  id: number = randomRuleId(),
): Promise<number | undefined> {
  const referer = refererFor(access);
  if (!referer) return undefined;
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
          // A plain string is a substring match; `||host` is the whole host.
          urlFilter: scope === 'host' ? `||${new URL(url).hostname}` : url,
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

export async function removeRefererRule(id: number | undefined): Promise<void> {
  if (id === undefined) return;
  installed.delete(id);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => void 0);
}

/** Run `fn` with the Referer rule in place (none without a Referer). */
export async function withRefererRule<T>(
  url: string,
  scope: Scope,
  access: PageAccess,
  fn: () => Promise<T>,
): Promise<T> {
  const id = await addRefererRule(url, scope, access);
  try {
    return await fn();
  } finally {
    await removeRefererRule(id);
  }
}
