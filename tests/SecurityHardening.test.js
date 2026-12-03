// Regression tests for the security-review fixes (issues #127, #128, #129,
// #133-#136, #138, #144). Each test pins the exact failure mode the review
// reproduced, so a regression shows up as the original bug.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { setProviderKey } = require('../lib/ceoAgentServer');
const { validateKeyShape, verifyProviderKey } = require('../lib/providerKeyValidation');
const { evaluateApiRequest } = require('../lib/apiRequestGuard');
const { InMemoryRateLimiter, rateLimitKey } = require('../ceo-core/RateLimiter');
const { WorkflowRuntime } = require('../ceo-core/WorkflowRuntime');
const { WorkflowScheduler } = require('../ceo-core/WorkflowScheduler');
const { SkillRegistry } = require('../ceo-core/SkillRegistry');
const { SkillExecutor } = require('../ceo-core/SkillExecutor');

function tmpEnv(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents);
  return file;
}

function headers(map) {
  return { get: name => (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null) };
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

// --- #127: cross-site / rebinding guard ------------------------------------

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

// --- #133-#136: workflow engine ----------------------------------------------

test('#133 a retrying step is scheduled and picked up by WorkflowScheduler', async () => {
  let calls = 0;
  const runtime = new WorkflowRuntime();
  runtime.registerExecutor('flaky', async () => { calls += 1; return calls < 2 ? { status: 'failed', error: 'transient' } : { status: 'ok' }; });
  const workflow = { id: 'wf', steps: [{ id: 's1', type: 'flaky', max_attempts: 3 }] };
  const first = await runtime.execute({ workflow });
  assert.equal(first.status, 'waiting');
  const scheduler = new WorkflowScheduler({ runtime, workflowResolver: () => workflow, clock: () => new Date(Date.now() + 60_000) });
  const ticked = await scheduler.tick();
  assert.deepEqual(ticked, [{ id: first.id, status: 'completed' }]);
  assert.equal(calls, 2);
});

test('#134 an audit failure after a successful step does not replay the side effect', async () => {
  let sends = 0;
  let failOnce = true;
  const runtime = new WorkflowRuntime({
    audit: { append: async entry => { if (entry.event === 'workflow.step.completed' && failOnce) { failOnce = false; throw new Error('audit down'); } } },
  });
  runtime.registerExecutor('send_email', async () => { sends += 1; return { status: 'ok' }; });
  const workflow = { id: 'wf2', steps: [{ id: 'e', type: 'send_email', max_attempts: 2 }] };
  const run = await runtime.execute({ workflow });
  const resumed = await runtime.resume(run.id, workflow);
  assert.equal(run.status, 'completed');
  assert.equal(resumed.status, 'completed');
  assert.equal(sends, 1);
});

test('#135 a bad condition fails the step instead of stranding the run in running', async () => {
  const runtime = new WorkflowRuntime();
  runtime.registerExecutor('x', async () => ({ status: 'ok' }));
  const run = await runtime.execute({ workflow: { id: 'wf3', steps: [{ id: 'c', type: 'x', condition: { field: 'a', operator: 'gt', value: 1 } }] } });
  assert.equal(run.status, 'failed');
  assert.match(run.steps[0].error, /Unsupported workflow condition operator/);
  assert.equal((await runtime.store.get(run.id)).status, 'failed');
});

test('#136 depends_on pointing at a later-declared step still completes', async () => {
  const runtime = new WorkflowRuntime();
  const order = [];
  runtime.registerExecutor('x', async ({ step }) => { order.push(step.id); return { status: 'ok' }; });
  const run = await runtime.execute({ workflow: { id: 'wf4', steps: [{ id: 'b', type: 'x', depends_on: 'a' }, { id: 'a', type: 'x' }] } });
  assert.equal(run.status, 'completed');
  assert.deepEqual(order, ['a', 'b']);
});

test('#136 dependency cycles and unknown dependencies fail instead of waiting forever', async () => {
  const runtime = new WorkflowRuntime();
  runtime.registerExecutor('x', async () => ({ status: 'ok' }));
  const cycle = await runtime.execute({ workflow: { id: 'wf5', steps: [{ id: 'a', type: 'x', depends_on: 'b' }, { id: 'b', type: 'x', depends_on: 'a' }] } });
  assert.equal(cycle.status, 'failed');
  const unknown = await runtime.execute({ workflow: { id: 'wf6', steps: [{ id: 'a', type: 'x', depends_on: 'nope' }] } });
  assert.equal(unknown.status, 'failed');
  assert.match(unknown.steps[0].error, /Unknown dependency/);
});

test('#137 concurrent default run ids do not collide', async () => {
  const runtime = new WorkflowRuntime({ clock: () => new Date('2026-01-01T00:00:00Z') });
  runtime.registerExecutor('x', async () => ({ status: 'ok' }));
  const workflow = { id: 'wf7', steps: [{ id: 'a', type: 'x' }] };
  const [one, two] = await Promise.all([runtime.execute({ workflow }), runtime.execute({ workflow })]);
  assert.notEqual(one.id, two.id);
});

// --- #138: skill timeouts -----------------------------------------------------

test('#138 SkillExecutor times out a handler that ignores the abort signal', async () => {
  const registry = new SkillRegistry();
  registry.register('hang', { capability: 'test', handler: () => new Promise(() => {}) });
  const executor = new SkillExecutor(registry);
  const started = Date.now();
  const result = await executor.run('hang', {}, 50);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - started < 2000);
});
