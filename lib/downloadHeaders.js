/**
 * Response headers for serving a stored upload back (issue #146).
 *
 * - Content-Disposition used to interpolate the raw filename into a quoted
 *   header value. A non-Latin-1 name (e.g. a Cyrillic or emoji filename)
 *   made the Headers constructor throw, so the download 500'd. Now an ASCII
 *   fallback `filename="..."` plus RFC 5987/6266 `filename*=UTF-8''...` is sent.
 * - Content-Type was the uploader-supplied MIME type verbatim, so an upload
 *   declared as text/html could be served as HTML from the dashboard origin.
 *   Only an allowlist of inert types is echoed; everything else becomes
 *   application/octet-stream. `nosniff` stops browsers guessing, and a
 *   `sandbox` CSP neuters the response even if it is opened directly.
 */
const SAFE_DOWNLOAD_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'text/plain',
  'text/csv',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'audio/mpeg',
  'audio/wav',
  'video/mp4',
]);

function safeContentType(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return SAFE_DOWNLOAD_TYPES.has(base) ? base : 'application/octet-stream';
}

function asciiFallbackFilename(name) {
  const ascii = String(name || '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .trim();
  return ascii || 'download';
}

// RFC 5987 attr-char: ALPHA / DIGIT / "!#$&+-.^_`|~"
function rfc5987Encode(value) {
  return encodeURIComponent(String(value || ''))
    .replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentDisposition(filename) {
  const name = String(filename || '').replace(/[\r\n]/g, '') || 'download';
  return `attachment; filename="${asciiFallbackFilename(name)}"; filename*=UTF-8''${rfc5987Encode(name)}`;
}

/**
 * @param {{filename: string, mimeType?: string|null, size: number}} metadata
 * @returns {Record<string,string>}
 */
function downloadHeaders(metadata) {
  return {
    'Content-Type': safeContentType(metadata.mimeType),
    'Content-Disposition': contentDisposition(metadata.filename),
    'Content-Length': String(metadata.size),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cache-Control': 'private, no-store',
  };
}

module.exports = { downloadHeaders, contentDisposition, safeContentType, SAFE_DOWNLOAD_TYPES };
