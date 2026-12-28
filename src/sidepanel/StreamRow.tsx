import { useState } from 'react';
import { fileExt } from '../shared/file';
import { isTerminal, type Detection, type JobProgress, type Variant } from '../shared/types';
import { DebugPanel } from './DebugPanel';
import {
  formatBytes,
  formatDuration,
  formatEstimate,
  friendlyError,
  isIndeterminate,
  phaseText,
  statusText,
  variantLabel,
} from './format';
import { Icon } from './icons';
import { Thumb } from './Thumb';

interface Props {
  detection: Detection;
  progress?: JobProgress;
  dev?: boolean;
  onDownload: (det: Detection, variant: Variant | undefined) => void;
  onCancel: (jobId: string) => void;
  onRename: (det: Detection, name: string) => void;
  onDismiss: (det: Detection) => void;
}

// A row remounts when it moves between Detected and Downloads, so the chosen
// quality has to live outside it.
const picks = new Map<string, number>();

function defaultName(det: Detection): string {
  return det.customName ?? det.pageTitle ?? new URL(det.manifestUrl).hostname;
}

export function StreamRow({
  detection,
  progress,
  dev,
  onDownload,
  onCancel,
  onRename,
  onDismiss,
}: Props) {
  const [selected, setSelected] = useState(() => picks.get(detection.id) ?? 0); // variant index
  const [name, setName] = useState(() => defaultName(detection));

  const { supported, variants, kind } = detection;
  const variant: Variant | undefined = variants[selected] ?? variants[0];
  const active = !!progress && !isTerminal(progress.phase);
  const phase = progress?.phase;
  const kindLabel = kind === 'dash' ? 'DASH' : kind === 'file' ? 'FILE' : 'HLS';
  // Output extension shown next to the editable name (files keep theirs; HLS/DASH → mp4).
  const outExt = (kind === 'file' && fileExt(detection.manifestUrl)) || 'mp4';
  const duration = formatDuration(detection.durationSec);
  const size = detection.bytes ? formatBytes(detection.bytes) : variant ? formatEstimate(detection, variant) : '';

  const commitName = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setName(defaultName(detection)); // empty → revert
      return;
    }
    if (trimmed !== (detection.customName ?? detection.pageTitle)) {
      onRename(detection, trimmed);
    }
  };

  const pick = (index: number) => {
    picks.set(detection.id, index);
    setSelected(index);
  };
  const download = () => {
    pick(selected);
    onDownload(detection, variant);
  };

  const renderProgress = (p: JobProgress) => {
    // No remembered pick means the panel didn't start this job: don't guess its quality.
    const started = picks.has(detection.id) && variants.length > 1 && variant;
    const quality = started ? variantLabel(started) : undefined;
    const busy = isIndeterminate(p, kind);
    return (
      <div className="progress">
        {/* The percent sits by the bar, not in the sentence below: beside the
            Cancel button there is no room for both on one line. */}
        <div className="bar-line">
          <div
            className={`bar${busy ? ' bar--busy' : ''}`}
            role="progressbar"
            aria-label="Download progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={busy ? undefined : p.percent}
            aria-valuetext={statusText(p, kind, quality)}
          >
            <div className="bar-fill" style={busy ? undefined : { transform: `scaleX(${(p.percent ?? 0) / 100})` }} />
          </div>
          {!busy && <span className="percent">{p.percent}%</span>}
        </div>
        <div className="progress-line">
          <span className="phase" data-phase={p.phase}>
            {[phaseText(p, kind), quality].filter(Boolean).join(' · ')}
          </span>
          <button title="Cancel download" onClick={() => onCancel(p.jobId)}>
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const renderActions = () => (
    <>
      <div className="actions">
        {variants.length > 1 && (
          <select aria-label="Quality" value={selected} onChange={(e) => pick(Number(e.target.value))}>
            {variants.map((v, i) => {
              const estimate = formatEstimate(detection, v);
              return (
                <option key={i} value={i}>
                  {variantLabel(v)}
                  {estimate && ` · ${estimate}`}
                </option>
              );
            })}
          </select>
        )}
        {phase === 'done' ? (
          <>
            <span className="saved" role="status">
              <Icon name="check" size={14} />
              Saved
            </span>
            {progress?.downloadId !== undefined && (
              <button className="quiet" onClick={() => chrome.downloads.show(progress.downloadId!)}>
                <Icon name="folder" size={14} />
                Show in folder
              </button>
            )}
            <button className="dl dl--secondary" title="Download again" onClick={download}>
              Again
            </button>
          </>
        ) : (
          <button className="dl" onClick={download}>
            {phase === 'error' ? (
              <>
                <Icon name="retry" size={14} />
                Retry
              </>
            ) : (
              'Download'
            )}
          </button>
        )}
      </div>
      {phase === 'error' && (
        <div className="err" role="alert">
          <Icon name="alert" size={14} />
          <span>{friendlyError(progress?.error)}</span>
        </div>
      )}
      {phase === 'cancelled' && (
        <div className="note" role="status">
          Cancelled
        </div>
      )}
    </>
  );

  return (
    <div className={`row${supported ? '' : ' row--disabled'}${active ? ' row--active' : ''}`}>
      <div className="head">
        {supported && (
          <span className="name-hint">
            <Icon name="pencil" size={12} />
          </span>
        )}
        <input
          className="name"
          aria-label="File name"
          value={name}
          readOnly={!supported}
          spellCheck={false}
          title={detection.manifestUrl}
          placeholder="filename"
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => e.target.select()} // select-all so a click replaces the name
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
        {supported && <span className="ext">.{outExt}</span>}
        {!active && (
          <button
            className="dismiss icon-btn"
            title="Remove from list"
            aria-label="Remove from list"
            onClick={() => onDismiss(detection)}
          >
            <Icon name="x" size={14} />
          </button>
        )}
      </div>

      <div className="body">
        <Thumb detection={detection} previewUrl={variant?.url ?? detection.manifestUrl} />

        <div className="meta">
          <div className="sub">
            <span className="kind">{kindLabel}</span>
            {duration && <span>{duration}</span>}
            {size && <span>{size}</span>}
            {detection.encryption === 'aes-128' && (
              <span className="aes">
                <Icon name="lock" size={12} />
                AES
              </span>
            )}
          </div>

          {!supported ? (
            <div className="badge badge--off">
              <Icon name="ban" size={14} />
              <span>{detection.unsupportedReason} — can't be downloaded</span>
            </div>
          ) : active ? (
            renderProgress(progress)
          ) : (
            renderActions()
          )}
        </div>
      </div>

      {dev && <DebugPanel detection={detection} />}
    </div>
  );
}
