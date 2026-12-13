import { useEffect, useState } from 'react';
import { fileExt } from '../shared/file';
import { refererFor } from '../shared/request';
import { isTerminal, type Detection, type JobProgress, type Variant } from '../shared/types';
import { DebugPanel } from './DebugPanel';
import { HoverPreview } from './HoverPreview';
import { thumbnailFor } from './thumbnail';

interface Props {
  detection: Detection;
  progress?: JobProgress;
  dev?: boolean;
  onDownload: (det: Detection, variant: Variant | undefined) => void;
  onCancel: (jobId: string) => void;
  onRename: (det: Detection, name: string) => void;
  onDismiss: (det: Detection) => void;
}

function variantLabel(v: Variant): string {
  if (v.height) return `${v.height}p`;
  if (v.resolution) return v.resolution;
  if (v.bandwidth) return `${Math.round(v.bandwidth / 1000)} kbps`;
  return 'default';
}

function fmtDuration(sec?: number): string {
  if (!sec) return '';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function fmtSize(det: Detection, v: Variant): string {
  if (!det.durationSec || !v.bandwidth) return '';
  const bytes = (det.durationSec * v.bandwidth) / 8;
  const mb = bytes / 1e6;
  return mb > 1000 ? `~${(mb / 1000).toFixed(1)} GB` : `~${mb.toFixed(0)} MB`;
}

function fmtBytes(bytes: number): string {
  const mb = bytes / 1e6;
  return mb > 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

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
  const [thumb, setThumb] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [selected, setSelected] = useState(0); // variant index
  const [name, setName] = useState(() => defaultName(detection));

  // Best-effort poster frame (cached by id); the placeholder stays on failure.
  useEffect(() => {
    if (!detection.supported) return;
    let cancelled = false;
    thumbnailFor(detection)
      .then((d) => !cancelled && setThumb(d))
      .catch(() => void 0);
    return () => {
      cancelled = true;
    };
  }, [detection.id, detection.supported]);

  const variant: Variant | undefined = detection.variants[selected] ?? detection.variants[0];
  const active = !!progress && !isTerminal(progress.phase);
  // hls.js drives HLS preview; files play natively; DASH has no in-page preview.
  const canHoverPreview = detection.supported && detection.kind !== 'dash';
  const kindLabel =
    detection.kind === 'dash' ? 'DASH' : detection.kind === 'file' ? 'FILE' : 'HLS';
  // Output extension shown next to the editable name (files keep theirs; HLS/DASH → mp4).
  const outExt = (detection.kind === 'file' && fileExt(detection.manifestUrl)) || 'mp4';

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

  return (
    <div
      className={`row${detection.supported ? '' : ' row--disabled'}${active ? ' row--active' : ''}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="thumb">
        {hovered && canHoverPreview ? (
          <HoverPreview
            url={variant?.url ?? detection.manifestUrl}
            native={detection.kind === 'file'}
            referer={refererFor(detection)}
          />
        ) : thumb ? (
          <img src={thumb} alt="" />
        ) : (
          <div className="thumb-placeholder">{detection.supported ? '🎬' : '⛔'}</div>
        )}
      </div>

      <div className="meta">
        <div className="head">
          <input
            className="name"
            value={name}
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
          <span className="ext">.{outExt}</span>
          <button className="dismiss" title="Remove from list" onClick={() => onDismiss(detection)}>
            ✕
          </button>
        </div>
        <div className="sub">
          <span className="kind">{kindLabel}</span>
          {fmtDuration(detection.durationSec) ? ` · ${fmtDuration(detection.durationSec)}` : ''}
          {detection.bytes ? ` · ${fmtBytes(detection.bytes)}` : variant && fmtSize(detection, variant) ? ` · ${fmtSize(detection, variant)}` : ''}
          {detection.encryption === 'aes-128' ? ' · 🔒AES' : ''}
        </div>

        {!detection.supported ? (
          <div className="badge badge--off">{detection.unsupportedReason}</div>
        ) : active ? (
          <div className="progress">
            <div className="bar">
              <div className="bar-fill" style={{ width: `${progress?.percent ?? 0}%` }} />
            </div>
            <span className="phase">
              {progress?.phase}
              {progress?.phase === 'segments' && progress.total
                ? ` ${progress.fetched}/${progress.total}`
                : ''}
              {progress?.percent != null ? ` · ${progress.percent}%` : ''}
            </span>
            <button title="Cancel download" onClick={() => onCancel(progress.jobId)}>
              ✕
            </button>
          </div>
        ) : (
          <div className="actions">
            {detection.variants.length > 1 && (
              <select value={selected} onChange={(e) => setSelected(Number(e.target.value))}>
                {detection.variants.map((v, i) => (
                  <option key={i} value={i}>
                    {variantLabel(v)}
                  </option>
                ))}
              </select>
            )}
            {progress?.phase === 'done' ? (
              <>
                <span className="saved" role="status">✓ Saved</span>
                <button
                  className="dl dl--secondary"
                  title="Download again"
                  onClick={() => onDownload(detection, variant)}
                >
                  Again
                </button>
              </>
            ) : (
              <button className="dl" onClick={() => onDownload(detection, variant)}>
                {detection.kind === 'file' ? 'Download' : 'Download MP4'}
              </button>
            )}
            {progress?.phase === 'error' && <span className="err">{progress.error}</span>}
          </div>
        )}

        {dev && <DebugPanel detection={detection} />}
      </div>
    </div>
  );
}
