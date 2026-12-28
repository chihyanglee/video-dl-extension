// Download jobs stage their files on disk, in the extension's Origin Private
// File System (OPFS), never in memory: jobs/<jobId>/ holds the fetched tracks
// while the job runs, then out.mp4 until Chrome's download manager has copied
// it into the Downloads folder (a direct file is just file.<ext>). The service
// worker deletes a job's directory when the job fails or its download ends,
// and everything at browser startup.

const JOBS = 'jobs';

/** The job's directory, created if needed. */
export async function jobDir(jobId: string): Promise<FileSystemDirectoryHandle> {
  const jobs = await (await navigator.storage.getDirectory()).getDirectoryHandle(JOBS, { create: true });
  return jobs.getDirectoryHandle(jobId, { create: true });
}

/** Delete one job's files, or every job's when `jobId` is omitted. Never rejects. */
export async function removeJobFiles(jobId?: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const root = await navigator.storage.getDirectory();
      if (jobId) await (await root.getDirectoryHandle(JOBS)).removeEntry(jobId, { recursive: true });
      else await root.removeEntry(JOBS, { recursive: true });
      return;
    } catch (e) {
      if ((e as DOMException).name === 'NotFoundError') return;
      // A file is still open: a terminated ffmpeg worker releases its lock a
      // moment after the abort that reports the job's end.
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}
