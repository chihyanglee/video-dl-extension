import { useState } from 'react';
import { refererFor } from '../shared/request';
import type { Detection, Variant } from '../shared/types';
import { probe, type ProbeResult } from './fetch';
import { Icon } from './icons';

function variantLine(v: Variant): string {
  const label = v.height ? `${v.height}p` : v.resolution || (v.bandwidth ? `${Math.round(v.bandwidth / 1000)}kbps` : 'default');
  return `${label}${v.repId ? `[${v.repId}]` : ''} ${v.url}`;
}

/** Dev-only inspector: identity, captured headers, live probe + manifest viewer. */
export function DebugPanel({ detection }: { detection: Detection }) {
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null);
  const [manifest, setManifest] = useState<ProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const referer = refererFor(detection);

  const copy = (text: string, what: string) => {
    void navigator.clipboard.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied((c) => (c === what ? null : c)), 1200);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    await fn();
    setBusy(false);
  };

  const copyInfo = () =>
    copy(
      JSON.stringify(
        {
          kind: detection.kind,
          encryption: detection.encryption,
          live: detection.live,
          supported: detection.supported,
          durationSec: detection.durationSec,
          manifestUrl: detection.manifestUrl,
          pageUrl: detection.pageUrl,
          headers: detection.headers,
          variants: detection.variants,
        },
        null,
        2,
      ),
      'info',
    );

  return (
    <details className="dev" open>
      <summary>debug</summary>

      <div className="dev-actions">
        <button className={copied === 'info' ? 'copied' : undefined} onClick={copyInfo}>
          {copied === 'info' ? (
            <>
              <Icon name="check" size={12} /> Copied
            </>
          ) : (
            'Copy info'
          )}
        </button>
      </div>
      <span className="dev-status" role="status">
        {copied ? 'Copied' : ''}
      </span>

      <div className="dev-row">
        <span className="dev-k">kind</span>
        <span className="dev-v">{detection.kind}</span>
      </div>
      <div className="dev-row">
        <span className="dev-k">enc</span>
        <span className="dev-v">{detection.encryption}{detection.live ? ' · live' : ''}</span>
      </div>
      <div className="dev-row">
        <span className="dev-k">url</span>
        <span className="dev-v">{detection.manifestUrl}</span>
        <button
          type="button"
          className={`icon-btn${copied === 'url' ? ' copied' : ''}`}
          aria-label="Copy URL"
          title="Copy URL"
          onClick={() => copy(detection.manifestUrl, 'url')}
        >
          <Icon name={copied === 'url' ? 'check' : 'copy'} size={14} />
        </button>
      </div>
      {detection.headers.referer && (
        <div className="dev-row">
          <span className="dev-k">referer</span>
          <span className="dev-v">{detection.headers.referer}</span>
        </div>
      )}
      <div className="dev-row">
        <span className="dev-k">page</span>
        <span className="dev-v">{detection.pageUrl}</span>
      </div>
      <div className="dev-row">
        <span className="dev-k">variants</span>
        <span className="dev-v">{detection.variants.map(variantLine).join('\n')}</span>
      </div>
      <div className="dev-row">
        <span className="dev-k">id</span>
        <span className="dev-v">{detection.id}</span>
      </div>

      <div className="dev-actions">
        <button
          disabled={busy}
          onClick={() => run(async () => setProbeResult(await probe(detection.manifestUrl, referer)))}
        >
          Probe
        </button>
        <button
          disabled={busy}
          onClick={() => run(async () => setManifest(await probe(detection.manifestUrl, referer, 4000)))}
        >
          View manifest
        </button>
      </div>

      {probeResult && (
        <div className="dev-row">
          <span className="dev-k">probe</span>
          <span className="dev-v">
            {probeResult.error
              ? `error: ${probeResult.error}`
              : `HTTP ${probeResult.status} · ${probeResult.contentType || '(no content-type)'}`}
          </span>
        </div>
      )}
      {manifest && (
        <pre className="dev-manifest">
          {manifest.error
            ? `error: ${manifest.error}`
            : `HTTP ${manifest.status} · ${manifest.contentType}\n\n${manifest.text ?? ''}`}
        </pre>
      )}
    </details>
  );
}
