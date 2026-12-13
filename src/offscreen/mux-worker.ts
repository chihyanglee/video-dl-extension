// Runs one ffmpeg.wasm remux in a worker of its own (stop it with terminate()).
//
// Inputs and output are OPFS files (shared/jobFiles.ts), so nothing scales with
// the video's size in memory: the inputs are mounted read-only (WORKERFS reads
// them lazily), and the output is a device whose writes go straight into the
// file through a synchronous access handle — which only a worker can open.

export interface MuxRequest {
  dir: FileSystemDirectoryHandle;
  inputs: string[]; // file names in `dir`; the extension tells ffmpeg the container
  output: string;
  coreURL: string;
  wasmURL: string;
}
export type MuxReply = { ok: true } | { ok: false; error: string };

// The slice of the Emscripten module @ffmpeg/core exposes that we use.
interface Stream {
  position: number;
}
interface FFmpegCore {
  FS: {
    mkdir(path: string): void;
    mount(type: unknown, opts: { files: File[] }, path: string): void;
    filesystems: { WORKERFS: unknown };
    makedev(major: number, minor: number): number;
    registerDevice(dev: number, ops: object): void;
    mkdev(path: string, mode: number, dev: number): void;
  };
  setLogger(fn: (log: { type: string; message: string }) => void): void;
  exec(...args: string[]): void;
  ret: number;
}

async function mux({ dir, inputs, output, coreURL, wasmURL }: MuxRequest): Promise<void> {
  // The ESM core (see the note in ffmpeg.ts). The URL fragment is how
  // @ffmpeg/core is told where its .wasm lives.
  const { default: createCore } = await import(/* @vite-ignore */ coreURL);
  const core: FFmpegCore = await createCore({
    mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL }))}`,
  });
  let lastLog = '';
  core.setLogger(({ message }) => (lastLog = message));

  const files = await Promise.all(inputs.map(async (name) => (await dir.getFileHandle(name)).getFile()));
  core.FS.mkdir('/in');
  core.FS.mount(core.FS.filesystems.WORKERFS, { files }, '/in');

  const out = await (await dir.getFileHandle(output, { create: true })).createSyncAccessHandle();
  try {
    const dev = core.FS.makedev(64, 0);
    core.FS.registerDevice(dev, {
      read: (_s: Stream, buf: Uint8Array, offset: number, length: number, at: number) =>
        out.read(buf.subarray(offset, offset + length), { at }),
      write: (_s: Stream, buf: Uint8Array, offset: number, length: number, at: number) =>
        out.write(buf.subarray(offset, offset + length), { at }),
      // The mp4 muxer seeks back to fill in sizes once the data is written.
      llseek: (s: Stream, offset: number, whence: number) =>
        offset + (whence === 1 ? s.position : whence === 2 ? out.getSize() : 0),
    });
    core.FS.mkdev('/out.mp4', 0o666, dev);
    // -y: the device node already exists. No +faststart: moving the index to
    // the front rewrites the whole file, a second full pass over many GB.
    core.exec('-y', ...inputs.flatMap((name) => ['-i', `/in/${name}`]), '-c', 'copy', '/out.mp4');
    if (core.ret !== 0) throw new Error(`ffmpeg exited with code ${core.ret}: ${lastLog}`);
    out.flush();
  } finally {
    out.close();
  }
}

self.onmessage = ({ data }: MessageEvent<MuxRequest>) => {
  mux(data).then(
    () => self.postMessage({ ok: true } satisfies MuxReply),
    (e) => self.postMessage({ ok: false, error: String(e) } satisfies MuxReply),
  );
};
