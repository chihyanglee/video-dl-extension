import Hls from 'hls.js';
import { useEffect, useRef } from 'react';
import { addRefererRule, hlsXhrSetup, refererFor, removeRefererRule } from '../shared/request';
import type { Detection } from '../shared/types';

interface Props {
  url: string; // HLS playlist, or the file itself when `native`
  native?: boolean; // direct file → plain <video src>, no hls.js
  detection: Detection; // whose media it is
}

/**
 * On-mount mini-player. Mounted only while a row is previewing (parent controls
 * lifetime, and keeps it to one instance across the panel). HLS streams go through
 * hls.js; direct files play natively (cross-origin playback needs no CORS).
 */
export function HoverPreview({ url, native, detection }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let hls: Hls | null = null;
    let unmounted = false;

    // Hotlink-protected hosts 403 without the page's Referer, which neither a
    // <video> nor hls.js can set — so a rule for the host lives as long as the
    // player (it streams over many requests). If the rule can't be installed,
    // try without it.
    const rule = addRefererRule(url, 'host', detection).catch(() => undefined);
    void rule.then(() => {
      if (unmounted) return;
      if (native) {
        video.src = url;
        video.play().catch(() => void 0);
      } else if (Hls.isSupported()) {
        hls = new Hls({
          xhrSetup: hlsXhrSetup(detection),
          maxBufferLength: 4,
        });
        hls.loadSource(url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => void 0));
      }
    });

    return () => {
      unmounted = true;
      hls?.destroy();
      // A detached <video> keeps downloading its file until it is collected.
      video.removeAttribute('src');
      video.load();
      // Chained on the install, so a quick hover-out can't leave the rule behind.
      void rule.then(removeRefererRule);
    };
    // Not `detection` itself: every list update makes a new object, which would
    // restart the player. These are all the request takes from it.
  }, [url, native, refererFor(detection), detection.headers.authorization]);

  return (
    <video
      ref={videoRef}
      muted
      playsInline
      loop
      className="hover-preview"
    />
  );
}
