/**
 * Cross-site / DNS-rebinding request policy for the dashboard API (issue
 * #127). Pure function, no Node or Next.js dependencies, so it runs in the
 * Edge middleware runtime and in plain `node --test`.
 */

const EXEMPT_PREFIXES = Object.freeze(['/api/webhooks/', '/api/dispatch']);
const JSON_POST_ROUTES = Object.freeze(['/api/config', '/api/chat', '/api/agents/create', '/api/session']);
const LOOPBACK_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
const SAFE_METHODS = Object.freeze(['GET', 'HEAD', 'OPTIONS']);

/** Strips an optional :port and lowercases. "[::1]:3000" -> "[::1]". */
function hostnameOf(hostHeader) {
  const value = String(hostHeader || '').trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const colon = value.indexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

function parseAllowedHosts(raw) {
  return String(raw || '')
    .split(',')
    .map(entry => hostnameOf(entry))
    .filter(Boolean);
}

function isLoopbackHost(hostHeader) {
  return LOOPBACK_HOSTNAMES.includes(hostnameOf(hostHeader));
}

function isAllowedHost(hostHeader, allowedHosts) {
  const hostname = hostnameOf(hostHeader);
  if (!hostname) return false;
  return LOOPBACK_HOSTNAMES.includes(hostname) || allowedHosts.includes(hostname);
}

/**
 * @param {object} input
 * @param {string} input.method HTTP method.
 * @param {string} input.pathname Request path.
 * @param {object} input.headers Lowercase header map (host, origin, sec-fetch-site, content-type).
 * @param {string} [input.allowedHosts] Comma-separated extra hostnames (CEO_AGENT_ALLOWED_HOSTS).
 * @returns {{allowed: true} | {allowed: false, status: number, reason: string}}
 */
function evaluateApiRequest({ method, pathname, headers = {}, allowedHosts }) {
  const path = String(pathname || '');
  if (EXEMPT_PREFIXES.some(prefix => path === prefix || path.startsWith(prefix))) {
    return { allowed: true };
  }

  const extraHosts = parseAllowedHosts(allowedHosts);
  if (!isAllowedHost(headers.host, extraHosts)) {
    return { allowed: false, status: 421, reason: 'Host not allowed. Set CEO_AGENT_ALLOWED_HOSTS to serve this hostname.' };
  }

  // Browsers always send Sec-Fetch-Site on modern versions; non-browser
  // clients (curl, scripts) send neither it nor Origin and are not a CSRF
  // vector, so absence is allowed.
  const fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { allowed: false, status: 403, reason: 'Cross-site requests are not allowed.' };
  }

  if (headers.origin && headers.origin !== 'null') {
    let originHost = '';
    try {
      originHost = new URL(headers.origin).host;
    } catch {
      return { allowed: false, status: 403, reason: 'Malformed Origin header.' };
    }
    // Full host:port equality: a different local app on another port is a
    // different origin and must not pass.
    if (!isAllowedHost(originHost, extraHosts) || originHost.toLowerCase() !== String(headers.host || '').trim().toLowerCase()) {
      return { allowed: false, status: 403, reason: 'Cross-origin requests are not allowed.' };
    }
  } else if (headers.origin === 'null') {
    return { allowed: false, status: 403, reason: 'Opaque-origin requests are not allowed.' };
  }

  const upperMethod = String(method || 'GET').toUpperCase();
  if (!SAFE_METHODS.includes(upperMethod) && JSON_POST_ROUTES.includes(path)) {
    const contentType = String(headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return { allowed: false, status: 415, reason: 'Content-Type must be application/json.' };
    }
  }

  return { allowed: true };
}

module.exports = {
  evaluateApiRequest,
  hostnameOf,
  parseAllowedHosts,
  isLoopbackHost,
  EXEMPT_PREFIXES,
  JSON_POST_ROUTES,
};
