import { useEffect, useState } from 'react';
import { send } from '../shared/messages';
import { PAUSE_KEY } from '../shared/storage';
import { isListed, isTerminal, type Detection } from '../shared/types';
import { Icon } from './icons';
import { StreamRow } from './StreamRow';
import { useActiveTab, useDetections, useTypedNames } from './useDetections';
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
  const [detections, typeName] = useTypedNames(useDetections(tabId));
  const { jobs, start, cancel, clear, rename } = useJobs();
  const [paused, setPaused] = usePaused();
  const [dev, setDev] = useState<boolean>(() => localStorage.getItem('dev') === '1');
  // "Clear list" can be undone for a few seconds: until then the service worker
  // keeps the cleared rows in the list, marked, and removes them itself.
  const clearedCount = detections.filter((d) => !isListed(d)).length;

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
  const detected = detections.filter((d) => !inDownloads.has(d.id) && isListed(d)).sort(order);
  const supported = detected.filter((d) => d.supported);
  const unsupported = detected.filter((d) => !d.supported);
  // Matches the toolbar badge: includes the rows that moved to Downloads.
  const found = detections.filter((d) => d.supported && isListed(d)).length;

  const row = (d: Detection, onDismiss: (det: Detection) => void) => (
    <StreamRow
      key={d.id}
      detection={d}
      progress={jobs[d.id]?.progress}
      dev={dev}
      onDownload={start}
      onCancel={cancel}
      onRename={(det, name) => {
        typeName(det.id, name);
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
        <div className="head-row">
          <h1>Video DL</h1>
          <div className="head-right">
            <span className="count" role="status">
              <span aria-hidden="true">{found} found</span>
              <span className="sr-only">
                {found} {found === 1 ? 'video' : 'videos'} found
              </span>
            </span>
            <button
              className={`icon-btn${paused ? ' on' : ''}`}
              title={paused ? 'Detection paused — click to resume' : 'Pause detection'}
              aria-label={paused ? 'Resume detection' : 'Pause detection'}
              aria-pressed={paused}
              onClick={() => setPaused(!paused)}
            >
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
            {/* The Downloads section is left alone: downloads aren't tied to the detected list. */}
            <button
              className="icon-btn"
              title="Clear the list"
              aria-label="Clear detected list"
              disabled={tabId == null || detected.length === 0}
              onClick={() => {
                if (tabId != null) void send({ type: 'CLEAR_DETECTIONS', tabId, ids: detected.map((d) => d.id) });
              }}
            >
              <Icon name="trash" />
            </button>
            <button
              className={`icon-btn${dev ? ' on' : ''}`}
              title="Debug info"
              aria-label="Debug info"
              aria-pressed={dev}
              onClick={() => {
                const next = !dev;
                setDev(next);
                localStorage.setItem('dev', next ? '1' : '0');
              }}
            >
              <Icon name="code" />
            </button>
          </div>
        </div>
        {/* In the header so Undo stays in reach however far the list is scrolled. */}
        {tabId != null && clearedCount > 0 && (
          <div className="banner" role="status">
            <span>
              Cleared {clearedCount} {clearedCount === 1 ? 'video' : 'videos'}
            </span>
            <button className="text-icon-btn" onClick={() => void send({ type: 'UNDO_CLEAR', tabId })}>
              <Icon name="undo" size={14} />
              Undo
            </button>
          </div>
        )}
      </header>

      {paused && (
        <div className="banner paused" role="status">
          <span>Detection is paused. New videos on this page won't be listed.</span>
          <button onClick={() => setPaused(false)}>Resume</button>
        </div>
      )}

      <main>
        {downloads.length > 0 && (
          <section className="dl-section">
            <div className="dl-header">
              <h2 className="section-label">Downloads</h2>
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
            {/* Dismiss here only forgets the finished job; a detection still on this tab drops back into Detected. */}
            {downloads.map((d) => row(d, (det) => clear(det.id)))}
          </section>
        )}

        {detected.length === 0 ? (
          downloads.length === 0 && (
            <div className="empty">
              <Icon name="video" size={28} />
              {paused ? (
                <>
                  <p>Detection is paused</p>
                  <button onClick={() => setPaused(false)}>Resume</button>
                </>
              ) : (
                <>
                  <p>No videos detected on this tab yet</p>
                  <p className="hint">Play a video on the page. If it is already playing, reload the page.</p>
                </>
              )}
            </div>
          )
        ) : (
          <>
            {downloads.length > 0 && <h2 className="section-label">Detected</h2>}
            {[...supported, ...unsupported].map((d) =>
              row(d, (det) => void send({ type: 'DISMISS_DETECTION', tabId: det.tabId, id: det.id })),
            )}
          </>
        )}
      </main>
    </div>
  );
}
