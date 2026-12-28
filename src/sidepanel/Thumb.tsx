import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { refererFor } from '../shared/request';
import type { Detection } from '../shared/types';
import { HoverPreview } from './HoverPreview';
import { Icon } from './icons';
import { thumbnailFor } from './thumbnail';

interface Props {
  detection: Detection;
  /** What the mini-player plays: the selected variant's URL. */
  previewUrl: string;
}

/** 'hover' ends when the pointer leaves; 'pinned' (click / keyboard) doesn't. */
type Mode = 'off' | 'hover' | 'pinned';

// Sweeping the pointer down the list must not start a stream per row.
const HOVER_DELAY_MS = 250;

// Each preview is a network stream plus a Referer rule, so only one per panel.
let activePreview: Dispatch<SetStateAction<Mode>> | undefined;

function claimPreview(setMode: Dispatch<SetStateAction<Mode>>): void {
  if (activePreview !== setMode) activePreview?.('off');
  activePreview = setMode;
}

/** A row's poster frame, and the mini-player that covers it on hover or click. */
export function Thumb({ detection, previewUrl }: Props) {
  const [thumb, setThumb] = useState<string>();
  const [loading, setLoading] = useState(detection.supported);
  const [mode, setMode] = useState<Mode>('off');
  const hoverTimer = useRef<number>(undefined);

  // Best-effort poster frame (cached by id); the placeholder stays on failure.
  useEffect(() => {
    if (!detection.supported) return;
    let cancelled = false;
    setLoading(true);
    thumbnailFor(detection)
      .then((d) => !cancelled && setThumb(d))
      .catch(() => void 0)
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [detection.id, detection.supported]);

  useEffect(
    () => () => {
      clearTimeout(hoverTimer.current);
      if (activePreview === setMode) activePreview = undefined;
    },
    [],
  );

  // hls.js drives HLS preview; files play natively; DASH has no in-page preview.
  const canPreview = detection.supported && detection.kind !== 'dash';
  const playing = canPreview && mode !== 'off';

  const content = (
    <>
      {thumb ? (
        <img src={thumb} alt="" />
      ) : loading ? (
        <span className="thumb-skeleton" />
      ) : (
        <span className="thumb-placeholder">
          <Icon name={detection.supported ? 'video' : 'ban'} size={20} />
        </span>
      )}
      {playing && (
        <HoverPreview url={previewUrl} native={detection.kind === 'file'} referer={refererFor(detection)} />
      )}
      {canPreview && !playing && (
        <span className="thumb-badge">
          <Icon name="play" size={10} />
        </span>
      )}
    </>
  );

  if (!canPreview) {
    return <div className={`thumb${detection.supported ? '' : ' is-unsupported'}`}>{content}</div>;
  }

  return (
    <button
      type="button"
      className="thumb"
      aria-label="Preview video"
      aria-pressed={mode === 'pinned'}
      onMouseEnter={() => {
        clearTimeout(hoverTimer.current);
        hoverTimer.current = window.setTimeout(() => {
          claimPreview(setMode);
          setMode((m) => (m === 'off' ? 'hover' : m));
        }, HOVER_DELAY_MS);
      }}
      onMouseLeave={() => {
        clearTimeout(hoverTimer.current);
        setMode((m) => (m === 'hover' ? 'off' : m));
      }}
      onClick={() => {
        clearTimeout(hoverTimer.current);
        claimPreview(setMode);
        setMode((m) => (m === 'pinned' ? 'off' : 'pinned'));
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        clearTimeout(hoverTimer.current);
        setMode('off');
      }}
      onBlur={() => setMode((m) => (m === 'pinned' ? 'off' : m))}
    >
      {content}
    </button>
  );
}
