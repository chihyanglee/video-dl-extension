import { useEffect, useState } from 'react';
import { send } from '../shared/messages';
import { PAUSE_KEY } from '../shared/storage';
import { isTerminal, type Detection } from '../shared/types';
import { StreamRow } from './StreamRow';
import { useActiveTab, useDetections } from './useDetections';
import { useJobs } from './useJobs';

/** The detection-pause flag: kept in storage.local, obeyed by the service worker. */
function usePaused(): [boolean, (next: boolean) => void] {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    void chrome.storage.local.get(PAUSE_KEY).then((r) => setPaused(!!r[PAUSE_KEY]));
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>): void => {
      if (PAUSE_KEY in changes) setPaused(!!changes[PAUSE_KEY].newValue);
    };
    chrome.storage.local.onChanged.addListener(onChanged);
    return () => chrome.storage.local.onChanged.removeListener(onChanged);
  }, []);
  return [paused, (next) => void chrome.storage.local.set({ [PAUSE_KEY]: next })];
}

export function App() {
  const tabId = useActiveTab();
  const detections = useDetections(tabId);
  const { jobs, start, cancel, clear, rename } = useJobs();
  const [paused, setPaused] = usePaused();
  const [dev, setDev] = useState<boolean>(() => localStorage.getItem('dev') === '1');

  const isActive = (d: Detection): boolean => {
    const phase = jobs[d.id]?.progress.phase;
    return !!phase && !isTerminal(phase);
  };
  const order = (a: Detection, b: Detection): number =>
    Number(isActive(b)) - Number(isActive(a)) || b.detectedAt - a.detectedAt;

  // Downloads section: every job, shown with the live detection when this tab
  // still has it (fresh name / variants), else the job's own snapshot — so a
  // download stays visible whichever tab is active.
  const live = new Map(detections.map((d) => [d.id, d]));
  const downloads = Object.entries(jobs)
    .map(([id, job]) => live.get(id) ?? job.detection)
    .filter((d): d is Detection => !!d)
    .sort(order);
  const inDownloads = new Set(downloads.map((d) => d.id));
  const finishedCount = downloads.filter((d) => !isActive(d)).length;

  // Detected list: whatever isn't already shown under Downloads.
  const detected = detections.filter((d) => !inDownloads.has(d.id)).sort(order);
  const supported = detected.filter((d) => d.supported);
  const unsupported = detected.filter((d) => !d.supported);

  const row = (d: Detection, onDismiss: (det: Detection) => void) => (
    <StreamRow
      key={d.id}
      detection={d}
      progress={jobs[d.id]?.progress}
      dev={dev}
      onDownload={start}
      onCancel={cancel}
      onRename={(det, name) => {
        // det.tabId, not the active tab: a Downloads row may belong to another tab.
        void send({ type: 'RENAME_DETECTION', tabId: det.tabId, id: det.id, name });
        rename(det.id, name);
      }}
      onDismiss={onDismiss}
    />
  );

  return (
    <div className="app">
      <header>
        <h1>Video DL</h1>
        <div className="head-right">
          <span className="count">{supported.length} found</span>
          <button
            className={`refresh${paused ? ' on' : ''}`}
            title={paused ? 'Detection paused — click to resume' : 'Pause detection'}
            aria-label={paused ? 'Resume detection' : 'Pause detection'}
            aria-pressed={paused}
            onClick={() => setPaused(!paused)}
          >
            {paused ? (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5v14l11-7z" />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="5" width="4" height="14" rx="1" />
                <rect x="14" y="5" width="4" height="14" rx="1" />
              </svg>
            )}
          </button>
          <button
            className={`devtoggle${dev ? ' on' : ''}`}
            title="Toggle debug info"
            aria-pressed={dev}
            onClick={() => {
              const next = !dev;
              setDev(next);
              localStorage.setItem('dev', next ? '1' : '0');
            }}
          >
            {'</>'}
          </button>
          <button
            className="refresh"
            title="Clear the list (page is not reloaded; new videos detect as they play)"
            aria-label="Clear detected list"
            disabled={tabId == null}
            onClick={() => {
              // Clear only — don't reload the page. Detection is observational,
              // so videos already loaded won't reappear, but new playback
              // re-detects normally. The Downloads section is left alone:
              // downloads aren't tied to the detected list.
              if (tabId != null) void send({ type: 'CLEAR_DETECTIONS', tabId });
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
        </div>
      </header>

      {downloads.length > 0 && (
        <section className="dl-section">
          <div className="dl-header">
            <span className="section-label">Downloads</span>
            {finishedCount > 0 && (
              <button
                className="link-btn"
                title="Remove finished, failed, and cancelled items (files already saved are not deleted)"
                onClick={() => clear()}
              >
                Clear finished{finishedCount > 1 ? ` (${finishedCount})` : ''}
              </button>
            )}
          </div>
          {/* ✕ here only forgets the finished job; a detection still on this tab drops back into Detected. */}
          {downloads.map((d) => row(d, (det) => clear(det.id)))}
        </section>
      )}

      {detected.length === 0 ? (
        downloads.length === 0 && (
          <p className="empty">No video streams detected on this tab yet. Play a video to detect it.</p>
        )
      ) : (
        <>
          {downloads.length > 0 && <div className="section-label">Detected</div>}
          {[...supported, ...unsupported].map((d) =>
            row(d, (det) => void send({ type: 'DISMISS_DETECTION', tabId: det.tabId, id: det.id })),
          )}
        </>
      )}
    </div>
  );
}
