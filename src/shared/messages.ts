import type { Detection, DownloadJob, JobProgress, StreamId } from './types';

// The typed runtime-message channel. Every message is a member of `Message`;
// send with `send()` and receive with `onMessage()` so both ends are checked.
//
// `runtime.sendMessage` broadcasts to every extension context except the
// sender, so a message needs no relaying: whoever cares listens for it.
//
// Detections and job records are NOT pushed over this channel. The service
// worker writes them to chrome.storage.session and readers watch those keys
// (shared/storage.ts).
export type Message =
  // side panel -> service worker
  | { type: 'RENAME_DETECTION'; tabId: number; id: StreamId; name: string }
  | { type: 'DISMISS_DETECTION'; tabId: number; id: StreamId }
  // "Clear list": these rows go when the undo window closes, unless undone first.
  | { type: 'CLEAR_DETECTIONS'; tabId: number; ids: StreamId[] }
  | { type: 'UNDO_CLEAR'; tabId: number }
  // `detection` is the snapshot kept in the job's record.
  | { type: 'START_DOWNLOAD'; job: DownloadJob; detection: Detection }
  | { type: 'CLEAR_JOBS'; detectionId?: StreamId } // finished records only
  // Jobs have gone quiet and there is no offscreen document: fail the dead ones.
  | { type: 'CHECK_JOBS' }
  // side panel -> offscreen
  | { type: 'CANCEL_DOWNLOAD'; jobId: string }
  // service worker -> offscreen (acked with { ok: true } once the job is queued)
  | { type: 'OFFSCREEN_START'; job: DownloadJob }
  // offscreen -> service worker: download a job's finished file
  // (a blob: URL of its OPFS file), then delete the job's files. Offscreen
  // documents have no chrome.downloads, and only the worker outlives the copy.
  | { type: 'SAVE_JOB_OUTPUT'; url: string; filename: string; jobId: string }
  // offscreen -> service worker (records it; cleans up on terminal phases) +
  // side panel (a sign of life: repeats a pending cancel).
  | { type: 'JOB_PROGRESS'; progress: JobProgress };

/** What a handler answers with. */
export interface Reply {
  ok: boolean;
  error?: string;
  downloadId?: number; // SAVE_JOB_OUTPUT: the chrome.downloads id
}

/** Send a message. Resolves with the reply, or undefined if nobody answered
 *  (no listener, or the receiving context went away). Never rejects. */
export function send(msg: Message): Promise<Reply | undefined> {
  return chrome.runtime.sendMessage(msg).catch(() => undefined) as Promise<Reply | undefined>;
}

/**
 * Listen for messages. Return a `Reply` (or a Promise of one) to answer;
 * return undefined to stay silent — do that for every message this context
 * doesn't own, or it would answer in place of the context that does. A thrown
 * error / rejected Promise is answered as `{ ok: false, error }`.
 * Returns the unsubscribe function.
 */
export function onMessage(
  handler: (msg: Message) => Reply | Promise<Reply> | undefined,
): () => void {
  const listener = (
    msg: Message,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (reply: Reply) => void,
  ): boolean => {
    let result: Reply | Promise<Reply> | undefined;
    try {
      result = handler(msg);
    } catch (e) {
      result = Promise.reject(e);
    }
    if (result === undefined) return false;
    Promise.resolve(result).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
    return true; // keep the channel open for the async reply
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => chrome.runtime.onMessage.removeListener(listener);
}
