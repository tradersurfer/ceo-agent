/**
 * Security response headers for every dashboard response (issue #140).
 *
 * The CSP is the backstop for model-supplied content: even if markdown
 * rendering regressed, `img-src` and `connect-src` keep the browser from
 * contacting third-party hosts, and `frame-ancestors 'none'` stops the
 * dashboard from being framed for clickjacking.
 *
 * script-src keeps 'unsafe-inline' because Next.js App Router emits inline
 * bootstrap scripts; moving to nonces would need per-request middleware
 * rendering. Development also needs 'unsafe-eval' for React Fast Refresh.
 * @param {{dev?: boolean}} [options]
 * @returns {{key: string, value: string}[]}
 */
function buildSecurityHeaders({ dev = false } = {}) {
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  return [
    { key: 'Content-Security-Policy', value: csp },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  ];
}

module.exports = { buildSecurityHeaders };
