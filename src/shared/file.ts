// Direct media files: the extensions we offer to download as-is.
const FILE_EXT = /\.(mp4|webm|mov|m4v|ogv|ogg)(?=$|[?#])/i;

/** Lower-cased media extension of a file URL ("mp4"), or undefined. */
export function fileExt(url: string): string | undefined {
  return FILE_EXT.exec(url)?.[1].toLowerCase();
}
