// Regression tests for the web hardening batch: #139 (request size limits,
// upload retention/quota), #140 (security headers), #145 (image support by
// resolved client), #146 (download headers), #147 (Stripe event dedupe).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  readJsonBody,
  readBodyText,
  checkChatLimits,
  declaredLengthExceeds,
  BodyTooLargeError,
  CHAT_LIMITS,
} = require('../lib/requestLimits');
const { downloadHeaders, safeContentType } = require('../lib/downloadHeaders');
const { clientAcceptsImageParts } = require('../lib/chatCapabilities');
const { buildSecurityHeaders } = require('../lib/securityHeaders');
const { handleStripeWebhook, RecentEventIds } = require('../app/api/webhooks/stripe/handler');

function streamingRequest(chunks, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  return new Request('http://127.0.0.1:3000/api/chat', { method: 'POST', body, headers, duplex: 'half' });
}

// --- #139 request bodies -------------------------------------------------------

test('#139 readJsonBody parses a normal body', async () => {
  const result = await readJsonBody(streamingRequest(['{"message":', '"hi"}']));
  assert.deepEqual(result, { ok: true, body: { message: 'hi' } });
});

test('#139 readJsonBody rejects an oversized body even without Content-Length (chunked)', async () => {
  const chunk = 'x'.repeat(16 * 1024);
  const result = await readJsonBody(streamingRequest(Array(10).fill(chunk)), 64 * 1024);
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
});

test('#139 a declared Content-Length over the limit is refused before reading', async () => {
  const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); } }); // endless
  const req = new Request('http://127.0.0.1:3000/x', { method: 'POST', body, duplex: 'half', headers: { 'content-length': '999999999' } });
  await assert.rejects(readBodyText(req, 1024), BodyTooLargeError);
  assert.equal(req.bodyUsed, false); // refused before a reader was taken
  assert.equal(declaredLengthExceeds(new Headers({ 'content-length': 'abc' }), 10), false);
});

test('#139 multi-byte characters split across chunks decode correctly', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ message: 'café 🚀' }));
  const body = new ReadableStream({
    start(c) { for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.slice(i, i + 1)); c.close(); },
  });
  const result = await readJsonBody(new Request('http://x/', { method: 'POST', body, duplex: 'half' }));
  assert.equal(result.body.message, 'café 🚀');
});

test('#139 malformed JSON is a 400, not a 413', async () => {
  const result = await readJsonBody(streamingRequest(['{nope']));
  assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid JSON body' });
});

test('#139 chat limits reject an oversized message and too many attachments', () => {
  assert.equal(checkChatLimits({ message: 'a'.repeat(CHAT_LIMITS.maxMessageChars + 1) }).status, 413);
  assert.equal(checkChatLimits({ message: 'hi', attachmentIds: Array(CHAT_LIMITS.maxAttachments + 1).fill('x') }).status, 400);
});

test('#139 chat history is trimmed oldest-first to the turn and character budgets', () => {
  const history = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }));
  const result = checkChatLimits({ message: 'hi', history });
  assert.equal(result.history.length, CHAT_LIMITS.maxHistoryTurns);
  assert.equal(result.history.at(-1).content, 'turn 119');
  assert.equal(result.history[0].content, `turn ${120 - CHAT_LIMITS.maxHistoryTurns}`);

  const big = Array.from({ length: 20 }, () => ({ role: 'user', content: 'y'.repeat(40_000) }));
  const trimmed = checkChatLimits({ message: 'hi', history: big }).history;
  const total = trimmed.reduce((n, t) => n + t.content.length, 0);
  assert.ok(total <= CHAT_LIMITS.maxHistoryChars, `history kept ${total} chars`);
  assert.ok(trimmed.every(t => t.content.length <= CHAT_LIMITS.maxTurnChars));
  assert.deepEqual(checkChatLimits({ message: 'hi', history: 'nope' }).history, []);
});

// --- #139 upload retention / quota ---------------------------------------------

function freshUploadStore(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-uploads-'));
  const previous = process.cwd();
  const savedEnv = {};
  for (const [k, v] of Object.entries(env)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
  process.chdir(dir);
  const modPath = require.resolve('../lib/uploadStore');
  delete require.cache[modPath];
  const store = require(modPath);
  process.chdir(previous);
  const restore = () => {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[modPath];
  };
  return { store, dir, restore };
}

test('#139 uploads older than the retention window are pruned on the next save', () => {
  const { store, restore } = freshUploadStore({ CEO_AGENT_UPLOAD_RETENTION_DAYS: '1' });
  try {
    const old = store.saveUpload({ filename: 'old.txt', buffer: Buffer.from('old') });
    const metaFile = path.join(store.UPLOAD_ROOT, old.fileId, 'metadata.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    meta.uploadedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    const fresh = store.saveUpload({ filename: 'new.txt', buffer: Buffer.from('new') });
    assert.equal(store.getUploadMetadata(old.fileId), null);
    assert.ok(store.getUploadMetadata(fresh.fileId));
  } finally {
    restore();
  }
});

test('#139 a save that would exceed the storage quota is refused', () => {
  const { store, restore } = freshUploadStore({ CEO_AGENT_UPLOAD_QUOTA_BYTES: '10' });
  try {
    store.saveUpload({ filename: 'a.txt', buffer: Buffer.from('123456') });
    assert.throws(() => store.saveUpload({ filename: 'b.txt', buffer: Buffer.from('123456') }), store.UploadQuotaError);
  } finally {
    restore();
  }
});

test('#139 pruning ignores directories that are not upload ids', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-prune-'));
  fs.mkdirSync(path.join(root, 'not-an-id'));
  const { pruneUploads } = require('../lib/uploadStore');
  assert.equal(pruneUploads({ root, retentionMs: 0, now: Date.now() + 1000 }), 0);
  assert.ok(fs.existsSync(path.join(root, 'not-an-id')));
});

// --- #146 download headers ------------------------------------------------------

test('#146 non-Latin-1 filenames produce valid headers (the old header threw)', () => {
  const name = 'отчёт 📊 "Q3".pdf';
  assert.throws(() => new Headers({ 'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"` }));
  const headers = new Headers(downloadHeaders({ filename: name, mimeType: 'application/pdf', size: 3 }));
  const cd = headers.get('content-disposition');
  assert.match(cd, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
  assert.equal(decodeURIComponent(cd.split("UTF-8''")[1]), name);
});

test('#146 attacker-chosen active content types are served as octet-stream with nosniff and a sandbox CSP', () => {
  for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/javascript', 'TEXT/HTML; charset=utf-8', '', null]) {
    assert.equal(safeContentType(type), 'application/octet-stream', String(type));
  }
  assert.equal(safeContentType('application/pdf'), 'application/pdf');
  assert.equal(safeContentType('Image/PNG'), 'image/png');
  const h = downloadHeaders({ filename: 'x.html', mimeType: 'text/html', size: 1 });
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.match(h['Content-Security-Policy'], /sandbox/);
});

test('#146 CR/LF in a stored filename cannot inject headers', () => {
  const h = new Headers(downloadHeaders({ filename: 'a\r\nSet-Cookie: x=1.txt', mimeType: 'text/plain', size: 1 }));
  assert.ok(!/[\r\n]/.test(h.get('content-disposition')));
  assert.equal(h.get('set-cookie'), null);
});

// --- #145 image support -----------------------------------------------------------

test('#145 OpenCode Zen (text-only) does not receive image parts; other clients do', () => {
  const zen = { name: 'zen' };
  const openrouter = { name: 'openrouter' };
  assert.equal(clientAcceptsImageParts(zen, { openCodeZenClient: zen }), false);
  assert.equal(clientAcceptsImageParts(openrouter, { openCodeZenClient: zen }), true);
  assert.equal(clientAcceptsImageParts({ acceptsImageParts: false }, { openCodeZenClient: zen }), false);
  assert.equal(clientAcceptsImageParts(null), false);
});

test('#145 chat route no longer hardcodes supportsImages = true', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'api', 'chat', 'route.ts'), 'utf8');
  assert.doesNotMatch(src, /supportsImages\s*=\s*true/);
  assert.match(src, /clientAcceptsImageParts\(client/);
});

// --- #140 security headers ---------------------------------------------------------

test('#140 production CSP blocks third-party images/connections and framing', () => {
  const headers = Object.fromEntries(buildSecurityHeaders({ dev: false }).map(h => [h.key, h.value]));
  const csp = headers['Content-Security-Policy'];
  assert.match(csp, /img-src 'self' data: blob:(;|$)/);
  assert.match(csp, /connect-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
});

test('#140 next.config applies the security headers to every path', async () => {
  const config = require('../next.config.js');
  const rules = await config.headers();
  assert.equal(rules[0].source, '/:path*');
  assert.ok(rules[0].headers.some(h => h.key === 'Content-Security-Policy'));
});

// --- #147 Stripe dedupe ---------------------------------------------------------------

const STRIPE_SECRET = 'whsec_dedupe_test';
function signed(body) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', STRIPE_SECRET).update(`${t}.${body}`, 'utf8').digest('hex');
  return { rawBody: body, signatureHeader: `t=${t},v1=${v1}`, secret: STRIPE_SECRET };
}

test('#147 a redelivered Stripe event is acknowledged but classified only once', async () => {
  let runs = 0;
  const skillExecutor = { run: async () => { runs += 1; return { status: 'ok', output: { transactionStatus: 'succeeded', actions: [] } }; } };
  const recentEvents = new RecentEventIds();
  const body = JSON.stringify({ id: 'evt_dupe', type: 'payment_intent.succeeded' });
  const first = await handleStripeWebhook({ ...signed(body), skillExecutor, recentEvents });
  const second = await handleStripeWebhook({ ...signed(body), skillExecutor, recentEvents });
  assert.equal(first.body.classified, true);
  assert.deepEqual(second, { httpStatus: 200, body: { received: true, duplicate: true } });
  assert.equal(runs, 1);
});

test('#147 an executor crash forgets the event id so the retry is processed', async () => {
  let runs = 0;
  const skillExecutor = { run: async () => { runs += 1; if (runs === 1) throw new Error('boom'); return { status: 'ok', output: { transactionStatus: 'x', actions: [] } }; } };
  const recentEvents = new RecentEventIds();
  const body = JSON.stringify({ id: 'evt_retry', type: 'x' });
  await assert.rejects(handleStripeWebhook({ ...signed(body), skillExecutor, recentEvents }), /boom/);
  const retry = await handleStripeWebhook({ ...signed(body), skillExecutor, recentEvents });
  assert.equal(retry.body.classified, true);
});

test('#147 the dedupe set is bounded and entries expire', () => {
  let now = 0;
  const ids = new RecentEventIds({ max: 3, ttlMs: 100, clock: () => now });
  for (const id of ['a', 'b', 'c', 'd']) ids.checkAndRecord(id);
  assert.equal(ids.seen.size, 3);
  assert.equal(ids.checkAndRecord('a'), false); // evicted
  assert.equal(ids.checkAndRecord('d'), true);
  now = 1000;
  assert.equal(ids.checkAndRecord('d'), false); // expired
});
