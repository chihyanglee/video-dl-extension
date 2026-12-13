import Hls from 'hls.js';
import { useEffect, useRef } from 'react';
import { addRefererRule, hostFilter, removeRefererRule } from '../shared/request';

interface Props {
  url: string; // HLS playlist, or the file itself when `native`
  native?: boolean; // direct file → plain <video src>, no hls.js
  referer: string;
}

/**
 * On-mount mini-player. Mounted only while a row is hovered (parent controls
 * lifetime), so at most one instance is live at a time. HLS streams go through
 * hls.js; direct files play natively (cross-origin playback needs no CORS).
 */
export function HoverPreview({ url, native, referer }: Props) {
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
    const rule = addRefererRule(hostFilter(url), referer).catch(() => undefined);
    void rule.then(() => {
      if (unmounted) return;
      if (native) {
        video.src = url;
        video.play().catch(() => void 0);
      } else if (Hls.isSupported()) {
        hls = new Hls({
          xhrSetup: (xhr) => {
            xhr.withCredentials = true;
          },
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
      void rule.then((id) => {
        if (id !== undefined) void removeRefererRule(id);
      });
    };
  }, [url, native, referer]);

  return (
    <video
      ref={videoRef}
      muted
      playsInline
      loop
      className="hover-preview"
      style={{ width: '100%', borderRadius: 6, background: '#000' }}
    />
  );
}
