/**
 * Per-install dashboard authentication (issue #127).
 *
 * The web dashboard APIs previously accepted any caller. This module:
 *   - requires CEO_AGENT_ADMIN_TOKEN (min 32 chars) for dashboard APIs
 *   - accepts the token via `x-admin-token` or an HttpOnly session cookie
 *   - auto-issues a session on loopback so the local dashboard keeps working
 *     after the operator opens it in a browser
 *
 * Dispatch and Stripe keep their own credentials and do not use this token.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isLoopbackHost } = require('./apiRequestGuard');

const COOKIE_NAME = 'ceo_agent_session';
const MIN_TOKEN_LENGTH = 32;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ENV_PATH = path.join(process.cwd(), '.env');

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) {
    // Compare against self so a length mismatch still takes similar time
    // without throwing from timingSafeEqual.
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function readCookie(header, name) {
  const raw = String(header || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

function getAdminToken(env = process.env) {
  return String(env.CEO_AGENT_ADMIN_TOKEN || '').trim();
}

function isAdminTokenConfigured(env = process.env) {
  return getAdminToken(env).length >= MIN_TOKEN_LENGTH;
}

function writeEnvValue(envPath, name, value) {
  const line = `${name}=${value}`;
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const pattern = new RegExp(`^${name}=.*$`, 'm');
  const next = pattern.test(existing)
    ? existing.replace(pattern, () => line)
    : `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`;
  const tmpPath = `${envPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, next, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, envPath);
}

/**
 * Ensures a usable admin token exists. Generates one into `.env` when the
 * operator has not set it yet, so a fresh install is never left open.
 * @param {object} [options]
 * @param {string} [options.envPath]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {string} The active token.
 */
function ensureAdminToken({ envPath = ENV_PATH, env = process.env } = {}) {
  if (isAdminTokenConfigured(env)) return getAdminToken(env);
  const token = crypto.randomBytes(32).toString('hex');
  env.CEO_AGENT_ADMIN_TOKEN = token;
  try {
    writeEnvValue(envPath, 'CEO_AGENT_ADMIN_TOKEN', token);
  } catch {
    // In-memory is enough for this process if the file cannot be written.
  }
  return token;
}

function signSession(token, now = Date.now()) {
  const exp = now + SESSION_TTL_MS;
  const payload = `v1.${exp}`;
  const mac = crypto.createHmac('sha256', token).update(payload).digest('hex');
  return `${payload}.${mac}`;
}

function verifySession(cookieValue, token, now = Date.now()) {
  const value = String(cookieValue || '');
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < now) return false;
  const payload = `v1.${parts[1]}`;
  const expected = crypto.createHmac('sha256', token).update(payload).digest('hex');
  return timingSafeEqualString(parts[2], expected);
}

function sessionCookieHeader(token, { secure = false } = {}) {
  const value = signSession(token);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function headersFrom(request) {
  if (!request) return { get: () => null };
  if (typeof request.headers?.get === 'function') return request.headers;
  return {
    get(name) {
      const key = String(name).toLowerCase();
      return request.headers?.[key] || request.headers?.[name] || null;
    },
  };
}

/**
 * @param {Request|{headers: any}} request
 * @param {object} [env]
 * @returns {boolean}
 */
function isAdminAuthenticated(request, env = process.env) {
  if (!isAdminTokenConfigured(env) && env.NODE_ENV !== 'test') {
    ensureAdminToken({ env });
  }
  const token = getAdminToken(env);
  if (token.length < MIN_TOKEN_LENGTH) return false;

  const headers = headersFrom(request);
  const headerToken = headers.get('x-admin-token');
  if (headerToken && timingSafeEqualString(headerToken, token)) return true;

  const cookie = readCookie(headers.get('cookie'), COOKIE_NAME);
  return verifySession(cookie, token);
}

function canAutoIssueLoopbackSession(request, env = process.env) {
  const headers = headersFrom(request);
  if (!isLoopbackHost(headers.get('host'))) return false;
  if (env.CEO_AGENT_DISABLE_LOOPBACK_SESSION === '1') return false;
  return true;
}

function unauthorizedResponse() {
  return { error: 'Authentication required.' };
}

module.exports = {
  COOKIE_NAME,
  MIN_TOKEN_LENGTH,
  SESSION_TTL_MS,
  timingSafeEqualString,
  getAdminToken,
  isAdminTokenConfigured,
  ensureAdminToken,
  signSession,
  verifySession,
  sessionCookieHeader,
  isAdminAuthenticated,
  canAutoIssueLoopbackSession,
  unauthorizedResponse,
  readCookie,
};
