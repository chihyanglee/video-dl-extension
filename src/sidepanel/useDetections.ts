import { useCallback, useEffect, useMemo, useState } from 'react';
import { detectionsKey } from '../shared/storage';
import type { Detection, StreamId } from '../shared/types';
import { namesInFlight, withTypedNames } from './plan';

/** The active tab of the window this panel lives in (null until known). */
export function useActiveTab(): number | null {
  const [tabId, setTabId] = useState<number | null>(null);

  useEffect(() => {
    let windowId: number | undefined;
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      windowId = tab?.windowId;
      if (tab?.id != null) setTabId(tab.id);
    });
    // A side panel belongs to one window; tab switches in other windows aren't ours.
    const onActivated = (info: { tabId: number; windowId: number }): void => {
      if (windowId === undefined || info.windowId === windowId) setTabId(info.tabId);
    };
    chrome.tabs.onActivated.addListener(onActivated);
    return () => chrome.tabs.onActivated.removeListener(onActivated);
  }, []);

  return tabId;
}

/**
 * A tab's detections, live. The service worker is the only writer of the
 * list (background/store.ts); this mirrors the storage key, so every change —
 * a new stream, a rename, a navigation clearing the tab — arrives the same way.
 */
export function useDetections(tabId: number | null): Detection[] {
  const [detections, setDetections] = useState<Detection[]>([]);

  useEffect(() => {
    setDetections([]);
    if (tabId == null) return;
    const key = detectionsKey(tabId);
    let stale = false; // unmounted, or a change event already delivered something newer
    void chrome.storage.session.get(key).then((res) => {
      if (!stale) setDetections((res[key] as Detection[] | undefined) ?? []);
    });
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>): void => {
      if (!(key in changes)) return;
      stale = true;
      setDetections((changes[key].newValue as Detection[] | undefined) ?? []);
    };
    chrome.storage.session.onChanged.addListener(onChanged);
    return () => {
      stale = true;
      chrome.storage.session.onChanged.removeListener(onChanged);
    };
  }, [tabId]);

  return detections;
}

/**
 * The stored list under the names typed in this panel that the store doesn't
 * show yet (plan.ts), and the function that takes a typed name.
 */
export function useTypedNames(stored: Detection[]): [Detection[], (id: StreamId, name: string) => void] {
  const [typed, setTyped] = useState<Record<StreamId, string>>({});
  useEffect(() => setTyped((prev) => namesInFlight(stored, prev)), [stored]);
  const detections = useMemo(() => withTypedNames(stored, typed), [stored, typed]);
  const typeName = useCallback((id: StreamId, name: string) => setTyped((prev) => ({ ...prev, [id]: name })), []);
  return [detections, typeName];
}
