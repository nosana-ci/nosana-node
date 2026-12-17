import path from 'path';

import type { DownloadDisposition } from './types.js';

const INLINE_SAFE_MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.tsv': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8',
  '.htm': 'text/plain; charset=utf-8',
  '.svg': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

/**
 * Picks a safe MIME type for inline previews. Deliberately serves HTML and SVG
 * as `text/plain` so untrusted container files cannot execute script on the
 * Job API origin.
 */
export function resolveInlineContentType(filename: string): string {
  const ext = path.posix.extname(filename).toLowerCase();
  return INLINE_SAFE_MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** Formats an RFC 5987 `Content-Disposition` header (`attachment` or `inline`). */
export function formatContentDisposition(
  filename: string,
  disposition: DownloadDisposition = 'attachment',
): string {
  const safeAscii = filename
    .replace(/[\r\n"\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeRfc5987ValueChars(filename);
  return `${disposition}; filename="${safeAscii || 'download'}"; filename*=UTF-8''${encoded}`;
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
