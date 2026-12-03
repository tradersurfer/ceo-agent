/**
 * Request size limits for the dashboard API (issue #139).
 *
 * Before this, every JSON route called `request.json()` on an unbounded body,
 * chat accepted an unbounded message and history (all of it forwarded to a
 * paid model), and uploads were fully buffered by `formData()` before the
 * 25 MB check ran. These helpers bound the work a single request can cause.
 *
 * Pure apart from reading the Web `Request` stream; no Next.js imports, so
 * they run under plain `node --test`.
 */

const DEFAULT_JSON_LIMIT_BYTES = 1024 * 1024; // 1 MiB -- generous for chat + history
const STRIPE_BODY_LIMIT_BYTES = 512 * 1024; // Stripe events are well under this
const MULTIPART_OVERHEAD_BYTES = 64 * 1024; // boundary + headers around one file

const CHAT_LIMITS = Object.freeze({
  maxMessageChars: 32_000,
  maxHistoryTurns: 50,
  maxTurnChars: 32_000,
  maxHistoryChars: 200_000,
  maxAttachments: 10,
});

class BodyTooLargeError extends Error {
  constructor(limit) {
    super(`Request body exceeds the ${limit}-byte limit.`);
    this.name = 'BodyTooLargeError';
    this.status = 413;
    this.limit = limit;
  }
}

/**
 * True when a declared Content-Length is present and over `limit`. A missing
 * or malformed header returns false; the streaming read still enforces it.
 */
function declaredLengthExceeds(headers, limit) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('content-length') : null;
  if (raw === null || raw === undefined || raw === '') return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > limit;
}

/**
 * Reads a request body as UTF-8 text, aborting as soon as more than `limit`
 * bytes have arrived -- whatever Content-Length claims (it can be absent with
 * chunked encoding, or lie).
 * @param {Request} request
 * @param {number} [limit]
 * @returns {Promise<string>}
 * @throws {BodyTooLargeError}
 */
async function readBodyText(request, limit = DEFAULT_JSON_LIMIT_BYTES) {
  if (declaredLengthExceeds(request.headers, limit)) throw new BodyTooLargeError(limit);
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw new BodyTooLargeError(limit);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

/**
 * `request.json()` with a size cap.
 * @returns {Promise<{ok: true, body: any} | {ok: false, status: number, error: string}>}
 */
async function readJsonBody(request, limit = DEFAULT_JSON_LIMIT_BYTES) {
  let text;
  try {
    text = await readBodyText(request, limit);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return { ok: false, status: 413, error: err.message };
    return { ok: false, status: 400, error: 'Could not read request body.' };
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
}

/**
 * Validates the size of a chat request and trims history to the budget.
 * Over-long messages are rejected (silently truncating what the user typed
 * would change its meaning); history is trimmed oldest-first, since the
 * client resends it every turn and the newest turns matter most.
 * @param {{message: string, history?: unknown, attachmentIds?: unknown[]}} input
 * @returns {{ok: true, history: object[]} | {ok: false, status: number, error: string}}
 */
function checkChatLimits({ message, history, attachmentIds = [] }, limits = CHAT_LIMITS) {
  if (typeof message === 'string' && message.length > limits.maxMessageChars) {
    return { ok: false, status: 413, error: `Message exceeds ${limits.maxMessageChars} characters.` };
  }
  if (Array.isArray(attachmentIds) && attachmentIds.length > limits.maxAttachments) {
    return { ok: false, status: 400, error: `At most ${limits.maxAttachments} attachments per message.` };
  }

  const turns = Array.isArray(history) ? history : [];
  const kept = [];
  let budget = limits.maxHistoryChars;
  for (let i = turns.length - 1; i >= 0 && kept.length < limits.maxHistoryTurns; i--) {
    const turn = turns[i];
    if (!turn || typeof turn.content !== 'string') continue;
    const content = turn.content.length > limits.maxTurnChars ? turn.content.slice(0, limits.maxTurnChars) : turn.content;
    if (content.length > budget) break;
    budget -= content.length;
    kept.push({ ...turn, content });
  }
  return { ok: true, history: kept.reverse() };
}

module.exports = {
  DEFAULT_JSON_LIMIT_BYTES,
  STRIPE_BODY_LIMIT_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  CHAT_LIMITS,
  BodyTooLargeError,
  declaredLengthExceeds,
  readBodyText,
  readJsonBody,
  checkChatLimits,
};
