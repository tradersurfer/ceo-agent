/**
 * Signed human-approval tokens for side-effecting Hermes task types
 * (issue #131). A token binds task type, project, and payload hash so a
 * stolen token cannot be replayed against a different action.
 */

const crypto = require('crypto');

const MIN_SECRET_LENGTH = 32;

function approvalSecret(env = process.env) {
  return String(env.CEO_AGENT_APPROVAL_SECRET || env.DISPATCH_SECRET || '').trim();
}

function payloadHash(payload) {
  const encoded = payload == null ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload));
  return crypto.createHash('sha256').update(encoded).digest('hex');
}

function signApproval({ secret, taskType, project, payload, ttlMs = 15 * 60 * 1000, now = Date.now() }) {
  if (!secret || String(secret).length < MIN_SECRET_LENGTH) {
    throw new Error('Approval secret must be at least 32 characters.');
  }
  const exp = now + ttlMs;
  const body = `v1.${exp}.${taskType}.${project}.${payloadHash(payload)}`;
  const mac = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return `${body}.${mac}`;
}

function verifyApproval(token, { secret, taskType, project, payload, now = Date.now() }) {
  if (!secret || String(secret).length < MIN_SECRET_LENGTH) return false;
  const value = String(token || '');
  const parts = value.split('.');
  if (parts.length !== 6 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < now) return false;
  if (parts[2] !== String(taskType) || parts[3] !== String(project)) return false;
  if (parts[4] !== payloadHash(payload)) return false;
  const body = parts.slice(0, 5).join('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const left = Buffer.from(parts[5], 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

module.exports = {
  MIN_SECRET_LENGTH,
  approvalSecret,
  payloadHash,
  signApproval,
  verifyApproval,
};
