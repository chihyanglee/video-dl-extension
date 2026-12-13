import type { MuxReply, MuxRequest } from './mux-worker';

// Single-threaded core is shipped as extension-origin assets under public/
// (MV3 CSP forbids loading wasm/JS from a remote CDN). Single-thread core needs
// no SharedArrayBuffer / COOP-COEP. Resolved at runtime via getURL.
// IMPORTANT: ffmpeg-core.js must be the **ESM** build (@ffmpeg/core dist/esm,
// `export default createFFmpegCore`): mux-worker.ts is a module worker, which
// can't importScripts and loads the core with `import(coreURL).default`. The
// UMD build has no default export.
const coreURL = chrome.runtime.getURL('ffmpeg-core/ffmpeg-core.js');
const wasmURL = chrome.runtime.getURL('ffmpeg-core/ffmpeg-core.wasm');

/**
 * Remux one or more tracks (TS or fMP4 files in `dir`) into `dir`/`output`, an
 * MP4, without re-encoding. DASH and demuxed HLS pass video + audio as two
 * inputs. Each call gets a fresh ffmpeg in its own worker: terminating the
 * worker is the only way to stop a running ffmpeg, which is what aborting
 * `signal` does.
 */
export async function muxToMp4(
  dir: FileSystemDirectoryHandle,
  inputs: string[],
  output: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./mux-worker.ts', import.meta.url), { type: 'module' });
  let stop = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      worker.onmessage = ({ data }: MessageEvent<MuxReply>) =>
        data.ok ? resolve() : reject(new Error(data.error));
      worker.onerror = (e) => reject(new Error(`ffmpeg worker: ${e.message}`));
      worker.postMessage({ dir, inputs, output, coreURL, wasmURL } satisfies MuxRequest);
    });
  } finally {
    signal.removeEventListener('abort', stop);
    worker.terminate();
  }
}
