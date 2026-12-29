/**
 * Dispatch caller identity (issue #130).
 *
 * DISPATCH_SECRET remains the default single-caller credential, but:
 *   - secrets shorter than 32 characters are rejected
 *   - DISPATCH_CALLERS can declare per-caller keys as `id:secret` pairs
 *   - optional DISPATCH_CALLER_SCOPES JSON scopes a caller to agents/task types
 *   - approved_by is taken from the authenticated caller, never the body
 */

const crypto = require('crypto');

const MIN_SECRET_LENGTH = 32;
const DEFAULT_CALLER_ID = 'dispatch';

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function parseCallers(env = process.env) {
  const callers = [];
  const raw = String(env.DISPATCH_CALLERS || '').trim();
  if (raw) {
    for (const entry of raw.split(',')) {
      const idx = entry.indexOf(':');
      if (idx <= 0) continue;
      const id = entry.slice(0, idx).trim();
      const secret = entry.slice(idx + 1).trim();
      if (id && secret) callers.push({ id, secret });
    }
  }
  const fallback = String(env.DISPATCH_SECRET || '').trim();
  if (fallback) {
    callers.push({ id: String(env.DISPATCH_CALLER_ID || DEFAULT_CALLER_ID).trim() || DEFAULT_CALLER_ID, secret: fallback });
  }
  return callers;
}

function parseScopes(env = process.env) {
  const raw = String(env.DISPATCH_CALLER_SCOPES || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function authenticateDispatch(provided, env = process.env) {
  const callers = parseCallers(env);
  if (!provided || callers.length === 0) return null;

  let matched = null;
  for (const caller of callers) {
    if (caller.secret.length < MIN_SECRET_LENGTH) continue;
    if (timingSafeEqualString(provided, caller.secret)) matched = caller;
  }
  if (!matched) return null;

  const scopes = parseScopes(env)[matched.id] || {};
  return {
    id: matched.id,
    agents: Array.isArray(scopes.agents) ? scopes.agents : null,
    taskTypes: Array.isArray(scopes.taskTypes) ? scopes.taskTypes : null,
  };
}

function isDispatchSecretConfigured(env = process.env) {
  return parseCallers(env).some(caller => caller.secret.length >= MIN_SECRET_LENGTH);
}

function callerMayDispatch(principal, { agent, taskType }) {
  if (!principal) return false;
  if (principal.agents && !principal.agents.includes(agent)) return false;
  if (principal.taskTypes && !principal.taskTypes.includes(taskType)) return false;
  return true;
}

function resolveTenantId(env = process.env) {
  const tenant = String(env.CEO_AGENT_TENANT_ID || '').trim();
  return tenant || null;
}

module.exports = {
  MIN_SECRET_LENGTH,
  DEFAULT_CALLER_ID,
  parseCallers,
  authenticateDispatch,
  isDispatchSecretConfigured,
  callerMayDispatch,
  resolveTenantId,
  timingSafeEqualString,
};
