// Regression tests for the Dec 2026 security review (issues #127-#132).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.CEO_AGENT_PROJECTS = process.env.CEO_AGENT_PROJECTS || 'test-project';
process.env.CEO_AGENT_APPROVERS = process.env.CEO_AGENT_APPROVERS || 'ceo_agent';
process.env.NODE_ENV = 'test';

const { setProviderKey } = require('../lib/ceoAgentServer');
const { validateKeyShape, verifyProviderKey } = require('../lib/providerKeyValidation');
const { evaluateApiRequest } = require('../lib/apiRequestGuard');
const {
  ensureAdminToken,
  isAdminAuthenticated,
  signSession,
  COOKIE_NAME,
  MIN_TOKEN_LENGTH,
} = require('../lib/adminAuth');
const { InMemoryRateLimiter, rateLimitKey, SupabaseRateLimiter } = require('../ceo-core/RateLimiter');
const { authenticateDispatch, callerMayDispatch, resolveTenantId } = require('../lib/dispatchAuth');
const { buildTask, recordDispatchMemory } = require('../app/api/dispatch/handler');
const { signApproval, verifyApproval } = require('../lib/approvalToken');
const HermesBridge = require('../departments-subagents/operations/hermes/src/HermesBridge');
const { makeFakeSupabase } = require('./helpers/fakeSupabase');

const ADMIN_TOKEN = 'a'.repeat(MIN_TOKEN_LENGTH);
const DISPATCH_SECRET = 'd'.repeat(32);

function tmpEnv(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents);
  return file;
}

function headers(map) {
  return { get: name => (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null) };
}

function requestWith(map) {
  return { headers: headers(map) };
}

// --- #128: .env writer -----------------------------------------------------

test('#128 setProviderKey refuses replacement-pattern characters and never copies other lines', () => {
  const envPath = tmpEnv('OPENROUTER_API_KEY=sk-or-v1-SECRET\nOPENCODE_ZEN_API_KEY=old\n');
  for (const payload of ['AAAAAAAAAAAAAAAAAAAA$`', "AAAAAAAAAAAAAAAAAAAA$'", 'AAAAAAAAAAAAAAAAAAAA$&', 'a\nDISPATCH_SECRET=x']) {
    assert.throws(() => setProviderKey('opencode', payload, envPath), /unsupported characters/);
  }
  assert.equal(fs.readFileSync(envPath, 'utf8'), 'OPENROUTER_API_KEY=sk-or-v1-SECRET\nOPENCODE_ZEN_API_KEY=old\n');
});

test('#128 setProviderKey replaces only the exact variable line', () => {
  const envPath = tmpEnv('# OPENAI_API_KEY=commented\nAZURE_OPENAI_API_KEY=keep\nOPENAI_API_KEY=old\n');
  setProviderKey('openai', 'sk-proj-newvalue1234567890', envPath);
  assert.equal(
    fs.readFileSync(envPath, 'utf8'),
    '# OPENAI_API_KEY=commented\nAZURE_OPENAI_API_KEY=keep\nOPENAI_API_KEY=sk-proj-newvalue1234567890\n',
  );
});

test('#128 key shape check rejects characters the .env writer cannot store, including for unverified providers', async () => {
  assert.equal(validateKeyShape('opencode', 'AAAAAAAAAAAAAAAAAAAA$`').ok, false);
  const result = await verifyProviderKey('opencode', 'AAAAAAAAAAAAAAAAAAAA$`');
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, 'invalid');
});

// --- #127: cross-site / rebinding guard + admin auth -----------------------

const sameOrigin = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };

test('#127 allows same-origin dashboard requests and non-browser local clients', () => {
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/config', headers: sameOrigin }).allowed, true);
  assert.equal(evaluateApiRequest({ method: 'GET', pathname: '/api/status', headers: { host: 'localhost:3000' } }).allowed, true);
});

test('#127 blocks cross-site text/plain CSRF to /api/config', () => {
  const decision = evaluateApiRequest({
    method: 'POST',
    pathname: '/api/config',
    headers: { host: '127.0.0.1:3000', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' },
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 403);
});

test('#127 blocks a foreign Origin even without Sec-Fetch-Site, including another local port', () => {
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/chat', headers: { ...sameOrigin, 'sec-fetch-site': null, origin: 'https://evil.example' } }).allowed, false);
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/chat', headers: { ...sameOrigin, 'sec-fetch-site': null, origin: 'http://127.0.0.1:8080' } }).allowed, false);
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/chat', headers: { ...sameOrigin, origin: 'null' } }).allowed, false);
});

test('#127 blocks DNS-rebinding Host values unless explicitly allowlisted', () => {
  const rebind = { ...sameOrigin, host: 'rebind.evil.example:3000', origin: 'http://rebind.evil.example:3000' };
  assert.equal(evaluateApiRequest({ method: 'GET', pathname: '/api/config', headers: rebind }).status, 421);
  assert.equal(evaluateApiRequest({ method: 'GET', pathname: '/api/config', headers: rebind, allowedHosts: 'rebind.evil.example' }).allowed, true);
});

test('#127 requires application/json on JSON POST routes', () => {
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/agents/create', headers: { ...sameOrigin, 'content-type': 'text/plain' } }).status, 415);
});

test('#127 leaves signature/secret-authenticated server-to-server routes alone', () => {
  const external = { host: 'hooks.example.com', 'content-type': 'application/json' };
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/webhooks/stripe', headers: external }).allowed, true);
  assert.equal(evaluateApiRequest({ method: 'POST', pathname: '/api/dispatch', headers: external }).allowed, true);
});

test('#127 dashboard APIs require the admin token or a valid session cookie', () => {
  const previous = process.env.CEO_AGENT_ADMIN_TOKEN;
  process.env.CEO_AGENT_ADMIN_TOKEN = ADMIN_TOKEN;
  try {
    assert.equal(isAdminAuthenticated(requestWith({})), false);
    assert.equal(isAdminAuthenticated(requestWith({ 'x-admin-token': ADMIN_TOKEN })), true);
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(signSession(ADMIN_TOKEN))}`;
    assert.equal(isAdminAuthenticated(requestWith({ cookie })), true);
    assert.equal(isAdminAuthenticated(requestWith({ cookie: `${COOKIE_NAME}=forged` })), false);
  } finally {
    if (previous === undefined) delete process.env.CEO_AGENT_ADMIN_TOKEN;
    else process.env.CEO_AGENT_ADMIN_TOKEN = previous;
  }
});

test('#127 ensureAdminToken generates a token of the required length', () => {
  const envPath = tmpEnv('');
  const env = {};
  const token = ensureAdminToken({ envPath, env });
  assert.equal(token.length >= MIN_TOKEN_LENGTH, true);
  assert.match(fs.readFileSync(envPath, 'utf8'), /^CEO_AGENT_ADMIN_TOKEN=/m);
});

// --- #129: rate limiting ----------------------------------------------------

test('#129 X-Forwarded-For is ignored unless a trusted proxy is configured, then only the right-most hop counts', () => {
  const h = headers({ 'x-forwarded-for': 'spoofed-1, 203.0.113.9' });
  assert.equal(rateLimitKey(h, 'chat', {}), 'chat:local');
  assert.equal(rateLimitKey(h, 'chat', { CEO_AGENT_TRUST_PROXY: '1' }), 'chat:203.0.113.9');
  assert.notEqual(rateLimitKey(h, 'chat', {}), rateLimitKey(h, 'dispatch', {}));
});

test('#129 in-memory limiter bounds the number of tracked keys', async () => {
  const limiter = new InMemoryRateLimiter({ maxKeys: 50 });
  for (let i = 0; i < 1000; i++) await limiter.check(`k${i}`);
  assert.ok(limiter.hits.size <= 50, `tracked ${limiter.hits.size} keys`);
});

test('#129 Supabase limiter prunes expired rows and fails closed on database errors', async () => {
  const supabase = makeFakeSupabase();
  supabase._rows('rate_limit_hits').push({ id: 1, rate_key: 'old', hit_at: new Date(Date.now() - 120_000).toISOString() });
  const limiter = new SupabaseRateLimiter({ supabase, windowMs: 60_000, maxRequests: 5 });
  await limiter.check('caller-a');
  assert.equal(supabase._rows('rate_limit_hits').some(row => row.rate_key === 'old'), false);

  const broken = new SupabaseRateLimiter({
    supabase: { from() { throw new Error('supabase down'); } },
  });
  assert.deepEqual(await broken.check('caller-a'), { allowed: false, remaining: 0 });
});

// --- #130: authenticated approver ------------------------------------------

test('#130 dispatch ignores body approved_by and binds identity to the authenticated caller', () => {
  const previousSecret = process.env.DISPATCH_SECRET;
  process.env.DISPATCH_SECRET = DISPATCH_SECRET;
  try {
    assert.equal(authenticateDispatch('short'), null);
    const principal = authenticateDispatch(DISPATCH_SECRET);
    assert.equal(principal.id, 'dispatch');
    const task = buildTask({
      agent: 'hermes',
      task_type: 'system_monitoring',
      project: 'test-project',
      approved_by: 'ceo_agent',
      payload: { tenantId: 'attacker-tenant' },
    }, principal);
    assert.equal(task.approved_by, 'dispatch');
    assert.notEqual(task.approved_by, 'ceo_agent');
  } finally {
    if (previousSecret === undefined) delete process.env.DISPATCH_SECRET;
    else process.env.DISPATCH_SECRET = previousSecret;
  }
});

test('#130 caller scopes reject agents or task types outside the grant', () => {
  const principal = { id: 'ops', agents: ['hermes'], taskTypes: ['system_monitoring'] };
  assert.equal(callerMayDispatch(principal, { agent: 'hermes', taskType: 'system_monitoring' }), true);
  assert.equal(callerMayDispatch(principal, { agent: 'sales_intake_agent', taskType: 'system_monitoring' }), false);
  assert.equal(callerMayDispatch(principal, { agent: 'hermes', taskType: 'cron_create' }), false);
});

// --- #131: Hermes allowlist, approval tokens, egress -----------------------

test('#131 execution-class Hermes task types are off the default allowlist', async () => {
  const bridge = new HermesBridge();
  assert.equal(bridge.allowedTaskTypes.includes('cron_create'), false);
  assert.equal(bridge.allowedTaskTypes.includes('sandbox_execution'), false);
  const result = await bridge.runTask({
    agent: 'hermes',
    type: 'cron_create',
    project: 'test-project',
    goal: 'schedule a job',
    task: 'create a cron job',
    approved_by: 'ceo_agent',
  });
  assert.equal(result.status, 'blocked');
});

test('#131 signed approval tokens bind task type, project, and payload', () => {
  const token = signApproval({
    secret: DISPATCH_SECRET,
    taskType: 'cron_create',
    project: 'test-project',
    payload: { job: 'nightly' },
  });
  assert.equal(verifyApproval(token, {
    secret: DISPATCH_SECRET,
    taskType: 'cron_create',
    project: 'test-project',
    payload: { job: 'nightly' },
  }), true);
  assert.equal(verifyApproval(token, {
    secret: DISPATCH_SECRET,
    taskType: 'sandbox_execution',
    project: 'test-project',
    payload: { job: 'nightly' },
  }), false);
});

test('#131 gateway hosts outside the egress allowlist are refused', () => {
  assert.equal(HermesBridge.gatewayHostAllowed('http://127.0.0.1:8642'), true);
  assert.equal(HermesBridge.gatewayHostAllowed('https://evil.example/v1'), false);
});

// --- #132: tenant from principal, RLS in schema ----------------------------

test('#132 dispatch memory uses the install tenant, never payload tenantId', async () => {
  const previous = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    tenant: process.env.CEO_AGENT_TENANT_ID,
  };
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
  process.env.CEO_AGENT_TENANT_ID = 'install-tenant';

  const writes = [];
  const MemoryClient = require('../sdk/MemoryClient');
  const original = MemoryClient.prototype.writeEntry;
  MemoryClient.prototype.writeEntry = async function writeEntry(entry) {
    writes.push(entry);
    return entry;
  };

  try {
    await recordDispatchMemory('hermes', {
      type: 'system_monitoring',
      project: 'test-project',
      approved_by: 'dispatch',
      tenantId: 'attacker-tenant',
      metadata: { tenantId: 'attacker-tenant' },
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].tenantId, 'install-tenant');
    assert.equal(resolveTenantId(), 'install-tenant');
  } finally {
    MemoryClient.prototype.writeEntry = original;
    if (previous.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previous.url;
    if (previous.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previous.key;
    if (previous.tenant === undefined) delete process.env.CEO_AGENT_TENANT_ID; else process.env.CEO_AGENT_TENANT_ID = previous.tenant;
  }
});

test('#132 schema SQL enables RLS and append-only audit protection', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', 'docs/persistence/workflow-persistence-schema.sql'), 'utf8');
  const memory = fs.readFileSync(path.join(__dirname, '..', 'docs/persistence/memory-schema.sql'), 'utf8');
  const rate = fs.readFileSync(path.join(__dirname, '..', 'docs/rate-limit/rate-limit-schema.sql'), 'utf8');
  for (const sql of [workflow, memory, rate]) {
    assert.match(sql, /enable row level security/);
    assert.match(sql, /to anon, authenticated using \(false\)/);
  }
  assert.match(workflow, /audit tables are append-only/);
});
