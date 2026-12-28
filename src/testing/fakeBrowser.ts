import { vi } from 'vitest';

// In-memory stand-ins, for tests only, for the parts of `chrome` and OPFS that
// the background modules use. Tests read the state back from what it returns.

type Data = Record<string, unknown>;
type Change = { oldValue?: unknown; newValue?: unknown };
type ChangeListener = (changes: Record<string, Change>) => void;

function storageArea(data: Data) {
  const listeners = new Set<ChangeListener>();
  const emit = (changes: Record<string, Change>): void => {
    if (Object.keys(changes).length) listeners.forEach((listener) => listener(changes));
  };
  return {
    // Copies in and out, as the real one serializes.
    get: async (keys: string | string[] | null) => {
      const wanted = keys === null ? Object.keys(data) : [keys].flat();
      return structuredClone(Object.fromEntries(wanted.filter((k) => k in data).map((k) => [k, data[k]])));
    },
    set: async (items: Data) => {
      const changes: Record<string, Change> = {};
      for (const [key, value] of Object.entries(structuredClone(items))) {
        changes[key] = { oldValue: data[key], newValue: value };
        data[key] = value;
      }
      emit(changes);
    },
    remove: async (keys: string | string[]) => {
      const changes: Record<string, Change> = {};
      for (const key of [keys].flat()) {
        if (!(key in data)) continue;
        changes[key] = { oldValue: data[key] };
        delete data[key];
      }
      emit(changes);
    },
    onChanged: {
      addListener: (listener: ChangeListener) => void listeners.add(listener),
      removeListener: (listener: ChangeListener) => void listeners.delete(listener),
    },
  };
}

/** A directory with only directories in it: all shared/jobFiles.ts touches. */
class Directory {
  readonly entries = new Map<string, Directory>();

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<Directory> {
    let entry = this.entries.get(name);
    if (!entry) {
      if (!options?.create) throw new DOMException(name, 'NotFoundError');
      this.entries.set(name, (entry = new Directory()));
    }
    return entry;
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw new DOMException(name, 'NotFoundError');
    if (entry.entries.size && !options?.recursive) throw new DOMException(name, 'InvalidModificationError');
    this.entries.delete(name);
  }
}

/** Put a fresh fake `chrome` and `navigator.storage` in place. */
export function installFakeBrowser() {
  const session: Data = {};
  const local: Data = {};
  const root = new Directory();
  const rules = new Map<number, chrome.declarativeNetRequest.Rule>();
  const downloads = new Map<number, { id: number; state: string }>();

  const fake = {
    session,
    local,
    /** Names under jobs/. */
    jobDirs: (): string[] => [...(root.entries.get('jobs')?.entries.keys() ?? [])],
    rules: (): chrome.declarativeNetRequest.Rule[] => [...rules.values()],
    /** Whether the offscreen document exists. */
    hasDocument: false,
    /** The state a new download is in by the time it is searched for. */
    downloadState: 'in_progress',
    /** Every message sent, and what answers them (undefined: nobody). */
    sent: [] as unknown[],
    respond: (_msg: unknown): unknown => undefined,
    /** Open tabs by id; chrome.tabs.get rejects for any other. */
    tabs: new Map<number, { title?: string; url?: string }>(),
  };

  vi.stubGlobal('chrome', {
    storage: { session: storageArea(session), local: storageArea(local) },
    runtime: {
      id: 'fake-extension-id',
      sendMessage: async (msg: unknown) => {
        fake.sent.push(msg);
        return fake.respond(msg);
      },
    },
    declarativeNetRequest: {
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }: chrome.declarativeNetRequest.UpdateRuleOptions) => {
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) {
          if (rules.has(rule.id)) throw new Error(`duplicate rule id ${rule.id}`);
          rules.set(rule.id, rule);
        }
      },
    },
    downloads: {
      download: async (_options: unknown) => {
        const id = downloads.size + 1;
        downloads.set(id, { id, state: fake.downloadState });
        return id;
      },
      search: async ({ id }: { id: number }) => [downloads.get(id)].filter(Boolean),
    },
    tabs: {
      get: async (tabId: number) => {
        const tab = fake.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { id: tabId, ...tab };
      },
    },
    offscreen: {
      Reason: { WORKERS: 'WORKERS', BLOBS: 'BLOBS' },
      hasDocument: async () => fake.hasDocument,
      createDocument: async (_options: unknown) => {
        fake.hasDocument = true;
      },
    },
  });
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } });

  return fake;
}
