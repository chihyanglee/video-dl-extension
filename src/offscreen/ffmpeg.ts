import { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';

// Single-threaded core is shipped as extension-origin assets under public/
// (MV3 CSP forbids loading wasm/JS from a remote CDN). Single-thread core needs
// no SharedArrayBuffer / COOP-COEP. Resolved at runtime via getURL.
// IMPORTANT: ffmpeg-core.js must be the **ESM** build (@ffmpeg/core dist/esm,
// `export default createFFmpegCore`). Vite bundles @ffmpeg/ffmpeg's worker as a
// module worker where importScripts is unavailable, so it falls back to
// `import(coreURL).default`; the UMD build has no default export and fails with
// "failed to import ffmpeg-core.js".
const coreURL = chrome.runtime.getURL('ffmpeg-core/ffmpeg-core.js');
const wasmURL = chrome.runtime.getURL('ffmpeg-core/ffmpeg-core.wasm');

let ffmpeg: FFmpeg | null = null;

async function ensureFfmpeg(): Promise<FFmpeg> {
  if (!ffmpeg) {
    ffmpeg = new FFmpeg();
    await ffmpeg.load({ coreURL, wasmURL });
  }
  return ffmpeg;
}

/** Kill the ffmpeg worker (the only way to stop a running exec). The next
 *  ensureFfmpeg() loads a fresh one. */
function terminate(): void {
  ffmpeg?.terminate();
  ffmpeg = null;
}

/** One input track: `name`'s extension hints the demuxer (input.ts / video.mp4). */
export interface MuxInput {
  name: string;
  data: Blob;
}

// Worker.postMessage rejects any ArrayBuffer over 0x7fe00000 bytes (~2 GiB,
// measured in Chrome 159), and ffmpeg.wasm moves every writeFile/readFile
// through one. So inputs go in as Blobs on a WORKERFS mount (read lazily, never
// copied), and big outputs come back as many small fMP4 pieces, not one file.
const FRAGMENT_ABOVE = 1.5 * 2 ** 30; // input bytes; headroom under the limit
const IN_DIR = '/in';
const OUT_DIR = '/out';

async function run(ff: FFmpeg, args: string[]): Promise<void> {
  const code = await ff.exec(args);
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
}

/**
 * Remux one or more elementary tracks (TS or fMP4) into a single MP4 without
 * re-encoding. DASH and demuxed HLS pass video + audio as two inputs.
 * Aborting `signal` stops ffmpeg and rejects.
 */
export async function muxToMp4(inputs: MuxInput[], signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const ff = await ensureFfmpeg();
  signal.throwIfAborted(); // cancelled during the load: the listener below would never fire
  signal.addEventListener('abort', terminate, { once: true });
  try {
    await ff.createDir(IN_DIR).catch(() => void 0); // already there after the first job
    await ff.createDir(OUT_DIR).catch(() => void 0);
    await ff.mount(FFFSType.WORKERFS, { blobs: inputs }, IN_DIR);
    const args = [...inputs.flatMap((i) => ['-i', `${IN_DIR}/${i.name}`]), '-c', 'copy'];
    const read = async (name: string) => (await ff.readFile(`${OUT_DIR}/${name}`)) as BlobPart;

    if (inputs.reduce((n, i) => n + i.data.size, 0) < FRAGMENT_ABOVE) {
      await run(ff, [...args, '-movflags', '+faststart', `${OUT_DIR}/out.mp4`]);
      return new Blob([await read('out.mp4')], { type: 'video/mp4' });
    }

    // One fragmented-MP4 stream, cut into ~30 s files: with
    // individual_header_trailer=0 only the first piece has the header, so the
    // pieces concatenate back into one valid file. (The hls muxer would disable
    // the auto aac_adtstoasc that TS audio needs; the segment muxer keeps it.)
    await run(ff, [
      ...args,
      '-f', 'segment',
      '-segment_time', '30',
      '-segment_format', 'mp4',
      '-segment_format_options',
      'movflags=+frag_keyframe+empty_moov+delay_moov+default_base_moof+skip_trailer',
      '-individual_header_trailer', '0',
      `${OUT_DIR}/part%05d.mp4`,
    ]);
    const parts = (await ff.listDir(OUT_DIR))
      .map((f) => f.name)
      .filter((n) => n.startsWith('part'))
      .sort();
    let out = new Blob([], { type: 'video/mp4' });
    for (const name of parts) {
      // Fold in one piece at a time so Chrome can page the Blob to disk.
      out = new Blob([out, await read(name)], { type: 'video/mp4' });
      await ff.deleteFile(`${OUT_DIR}/${name}`);
    }
    return out;
  } catch (e) {
    // terminate() rejects the pending call with ffmpeg's own error; report the abort.
    signal.throwIfAborted();
    throw e;
  } finally {
    signal.removeEventListener('abort', terminate);
    // Clean the FS for the next job (a no-op error if the worker was terminated).
    await ff.unmount(IN_DIR).catch(() => void 0);
    for (const f of await ff.listDir(OUT_DIR).catch(() => [])) {
      if (!f.isDir) await ff.deleteFile(`${OUT_DIR}/${f.name}`).catch(() => void 0);
    }
  }
}
