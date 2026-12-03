const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(process.cwd());
const UPLOAD_ROOT = path.join(ROOT, '.uploads');
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Retention and quota (#139): uploads used to accumulate forever with no cap
// on total disk use. Expired uploads are pruned on each save, and a save that
// would push the store over quota is refused (after pruning).
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function storageLimits(env = process.env) {
  return {
    retentionMs: positiveNumber(env.CEO_AGENT_UPLOAD_RETENTION_DAYS, DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000,
    quotaBytes: positiveNumber(env.CEO_AGENT_UPLOAD_QUOTA_BYTES, DEFAULT_QUOTA_BYTES),
  };
}

class UploadQuotaError extends RangeError {
  constructor(quotaBytes) {
    super(`Upload storage is full (quota ${quotaBytes} bytes). Delete old uploads or raise CEO_AGENT_UPLOAD_QUOTA_BYTES.`);
    this.name = 'UploadQuotaError';
  }
}

/**
 * Deletes uploads older than the retention window and returns the bytes the
 * remaining uploads use. Only directories named like a fileId are touched.
 * @returns {number} Total bytes of the uploads kept.
 */
function pruneUploads({ root = UPLOAD_ROOT, now = Date.now(), retentionMs = storageLimits().retentionMs } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !FILE_ID_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    let metadata = null;
    try {
      metadata = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'));
    } catch {
      // Half-written or foreign directory: fall back to its mtime for age.
    }
    let uploadedAt = metadata && Date.parse(metadata.uploadedAt);
    if (!Number.isFinite(uploadedAt)) {
      try { uploadedAt = fs.statSync(dir).mtimeMs; } catch { continue; }
    }
    if (now - uploadedAt > retentionMs) {
      fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    total += metadata && Number.isFinite(metadata.size) ? metadata.size : 0;
  }
  return total;
}

/**
 * Strips any directory component and leading dots so a stored filename can
 * never escape its upload directory (path traversal) or resolve to a hidden
 * dotfile from an attacker-controlled name (e.g. "../../etc/passwd").
 * @param {string} rawName
 * @returns {string}
 */
function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || '').replace(/\\/g, '/')).trim();
  const stripped = base.replace(/^\.+/, '');
  return stripped || 'upload';
}

function metadataPath(fileId) {
  return path.join(UPLOAD_ROOT, fileId, 'metadata.json');
}

function contentPath(fileId, filename) {
  return path.join(UPLOAD_ROOT, fileId, filename);
}

/**
 * Saves an uploaded file's bytes to a scoped, non-world-readable directory
 * keyed by a fresh random fileId. Never trusts the caller-supplied filename
 * for path construction beyond its sanitized basename.
 * @param {object} input
 * @param {string} input.filename Original filename (display only, sanitized before use on disk).
 * @param {Buffer} input.buffer File contents.
 * @param {string} [input.mimeType] Best-effort content type, stored as metadata only.
 * @returns {{fileId: string, filename: string, size: number, mimeType: string|null, uploadedAt: string}}
 */
function saveUpload({ filename, buffer, mimeType = null }) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer.');
  if (buffer.length === 0) throw new RangeError('Refusing to store an empty upload.');
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new RangeError(`Upload exceeds the ${MAX_UPLOAD_BYTES}-byte limit.`);
  }

  const { retentionMs, quotaBytes } = storageLimits();
  const used = pruneUploads({ retentionMs });
  if (used + buffer.length > quotaBytes) throw new UploadQuotaError(quotaBytes);

  const fileId = crypto.randomUUID();
  const safeName = sanitizeFilename(filename);
  const dir = path.join(UPLOAD_ROOT, fileId);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(contentPath(fileId, safeName), buffer, { mode: 0o600 });

  const metadata = {
    fileId,
    filename: safeName,
    size: buffer.length,
    mimeType: mimeType || null,
    uploadedAt: new Date().toISOString(),
  };
  fs.writeFileSync(metadataPath(fileId), JSON.stringify(metadata, null, 2), { mode: 0o600 });

  return metadata;
}

/**
 * Returns stored metadata for a fileId, or null if the id is malformed or
 * unknown. The format check runs before any filesystem access so a
 * malicious fileId can never be used to probe or traverse the filesystem.
 * @param {string} fileId
 * @returns {{fileId: string, filename: string, size: number, mimeType: string|null, uploadedAt: string}|null}
 */
function getUploadMetadata(fileId) {
  if (typeof fileId !== 'string' || !FILE_ID_RE.test(fileId)) return null;
  try {
    return JSON.parse(fs.readFileSync(metadataPath(fileId), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Reads a previously saved upload's bytes back, or null if unknown.
 * @param {string} fileId
 * @returns {Buffer|null}
 */
function readUpload(fileId) {
  const metadata = getUploadMetadata(fileId);
  if (!metadata) return null;
  try {
    return fs.readFileSync(contentPath(fileId, metadata.filename));
  } catch {
    return null;
  }
}

module.exports = {
  UPLOAD_ROOT,
  MAX_UPLOAD_BYTES,
  saveUpload,
  getUploadMetadata,
  readUpload,
  sanitizeFilename,
  pruneUploads,
  storageLimits,
  UploadQuotaError,
};
