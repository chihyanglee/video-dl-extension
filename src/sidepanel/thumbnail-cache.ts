// Bounded thumbnail cache in chrome.storage.local. Without a cap, every detected
// stream's JPEG dataURL would persist forever and creep toward the storage quota.
const CACHE_PREFIX = 'thumb:';
const INDEX_KEY = 'thumb:__index';
export const MAX_THUMBNAILS = 100;

export async function getCachedThumb(id: string): Promise<string | undefined> {
  const res = await chrome.storage.local.get(CACHE_PREFIX + id);
  return res[CACHE_PREFIX + id] as string | undefined;
}

// Writes run one at a time: rows that finish together would otherwise each
// rewrite the index from the same stale read, and the ids that fell out of it
// could never be evicted.
let writes: Promise<unknown> = Promise.resolve();

export function setCachedThumb(id: string, dataUrl: string): Promise<void> {
  const write = async (): Promise<void> => {
    await chrome.storage.local.set({ [CACHE_PREFIX + id]: dataUrl });

    // Maintain a bounded recency index; evict oldest beyond MAX_THUMBNAILS.
    const res = await chrome.storage.local.get(INDEX_KEY);
    const index = ((res[INDEX_KEY] as string[] | undefined) ?? []).filter((x) => x !== id);
    index.push(id);
    if (index.length > MAX_THUMBNAILS) {
      const evicted = index.splice(0, index.length - MAX_THUMBNAILS);
      await chrome.storage.local.remove(evicted.map((e) => CACHE_PREFIX + e));
    }
    await chrome.storage.local.set({ [INDEX_KEY]: index });
  };
  const result = writes.then(write, write);
  writes = result.catch(() => undefined);
  return result;
}
