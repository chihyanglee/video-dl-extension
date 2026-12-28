import { defineManifest } from '@crxjs/vite-plugin';

export default defineManifest({
  manifest_version: 3,
  name: 'Video DL — Stream Downloader',
  version: '0.1.0',
  description:
    'Detect non-DRM HLS and DASH streams and direct video files, preview them, and download as MP4. No companion app.',
  minimum_chrome_version: '116',
  // Paths are relative to public/, which is copied to the root of dist/.
  icons: {
    16: 'icons/icon-16.png',
    32: 'icons/icon-32.png',
    48: 'icons/icon-48.png',
    128: 'icons/icon-128.png',
  },
  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },
  side_panel: {
    default_path: 'src/sidepanel/index.html',
  },
  action: {
    default_title: 'Video DL',
    default_icon: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
    },
  },
  permissions: [
    'webRequest',
    // Referer is a forbidden fetch header (fetch() silently drops it), so we
    // rewrite it with a scoped session rule to defeat CDN hotlink protection.
    'declarativeNetRequest',
    'storage',
    'downloads',
    'offscreen',
    'sidePanel',
    'tabs',
  ],
  host_permissions: ['<all_urls>'],
  // ffmpeg.wasm + offscreen need wasm-eval; bundled locally (no remote).
  content_security_policy: {
    extension_pages:
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
  },
});
