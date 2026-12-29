const fs = require('fs');
const path = require('path');
const { PROVIDER_ENV_VARS } = require('./providers');
const { DEFAULT_CEO_MODE } = require('../ceo-core/ceoModes');

const ROOT = path.resolve(process.cwd());
const CONFIG_PATH = path.join(ROOT, 'ceo-agent.config.json');
const ENV_PATH = path.join(ROOT, '.env');

let envLoaded = false;
function loadEnv() {
  if (envLoaded) return;
  envLoaded = true;
  if (!fs.existsSync(ENV_PATH)) return;
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = value;
  }
}
loadEnv();

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!config.costMode) config.costMode = 'flagship';
  if (!config.ceoMode) config.ceoMode = DEFAULT_CEO_MODE;
  return config;
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

/**
 * Masks an API key for safe display — never send the real key back to the browser.
 * @param {string} key Raw key.
 * @returns {string|null} Masked key, or null if too short/absent.
 */
function maskKey(key) {
  if (!key || key.length < 8) return null;
  return `${key.slice(0, 7)}${'•'.repeat(Math.max(key.length - 11, 4))}${key.slice(-4)}`;
}

/**
 * Writes (or replaces) one provider's API key as a `.env` line, and sets it
 * on `process.env` immediately so the running process picks it up without a
 * restart. Centralizes the read/regex-replace/append block that used to be
 * duplicated between here and `bin/setup.js` (see
 * docs/design/BYNGE-connection-scoping.md §2) — generalized to take a
 * provider id instead of being OpenRouter-specific, via the canonical
 * provider id -> env var table in `lib/providers.js`.
 * @param {string} providerId One of lib/providers.js's PROVIDER_IDS (e.g. "openrouter", "anthropic").
 * @param {string} newKey Raw API key value to store.
 * @param {string} [envPath] Path to the `.env` file to write. Defaults to
 *   this module's own process.cwd()-based ENV_PATH (correct for the Next.js
 *   server). Callers that must be cwd-independent — e.g. `bin/setup.js`,
 *   invoked as a CLI entry point from an arbitrary directory — should pass
 *   their own __dirname-resolved path explicitly.
 * @returns {string} The env var name the key was written under.
 */
function setProviderKey(providerId, newKey, envPath = ENV_PATH) {
  const envVar = PROVIDER_ENV_VARS[providerId];
  if (!envVar) {
    throw new Error(`Unknown provider id: ${providerId}`);
  }

  // Keys are written verbatim into a line-oriented file, so restrict them to
  // a conservative token alphabet. This blocks newline injection (extra env
  // lines) and any other character that could change how .env is parsed.
  if (typeof newKey !== 'string' || !ENV_VALUE_RE.test(newKey)) {
    throw new Error(`Refusing to write ${envVar}: key contains unsupported characters.`);
  }

  const envLine = `${envVar}=${newKey}`;
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  // Anchored, multiline, and non-global: matches only a line that STARTS
  // with exactly `NAME=`, never a longer name that merely contains it (e.g.
  // FOO_OPENAI_API_KEY=) and never a commented-out line.
  const linePattern = new RegExp(`^${escapeRegExp(envVar)}=.*$`, 'm');
  let next;
  if (linePattern.test(existing)) {
    // Replacer FUNCTION, not a replacement string: a replacement string would
    // interpret `$&`, `` $` `` and `$'` inside the user-supplied key and could
    // copy other lines (including other providers' keys) into this value.
    next = existing.replace(linePattern, () => envLine);
  } else {
    const needsNewline = existing.length > 0 && !existing.endsWith('\n');
    next = existing + (needsNewline ? '\n' : '') + envLine + '\n';
  }
  writeFileAtomic(envPath, next);
  process.env[envVar] = newKey;
  return envVar;
}

// Covers every real provider key format (sk-or-v1-…, sk-ant-…, sk-proj-…,
// AIza…, xai-…) without allowing whitespace, quotes, `$`, `#` or `=`.
const ENV_VALUE_RE = /^[A-Za-z0-9._\-:/+]{1,512}$/;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Writes via temp file + rename so a crash never leaves a half-written .env; mode 0600. */
function writeFileAtomic(filePath, contents) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, contents, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

const OpenRouterClient = require('../sdk/OpenRouterClient');
const AnthropicClient = require('../sdk/AnthropicClient');
const OpenAIClient = require('../sdk/OpenAIClient');
const GoogleClient = require('../sdk/GoogleClient');
const XaiClient = require('../sdk/XaiClient');
const OpenCodeZenClient = require('../sdk/OpenCodeZenClient');
const { loadAgentPrompt } = require('../sdk/PromptLoader');
const {
  createRuntime,
  buildActiveAgentList,
  buildConfiguredAgentList,
} = require('../ceo-core/runtimeFactory');

function buildSystemPrompt(config, agent) {
  return loadAgentPrompt({ root: ROOT, config, agent });
}

let cachedRuntime = null;
let cachedActiveAgents = null;
let modelsResolvedPromise = null;

/**
 * Returns a cached JECIRuntime built from the current local config, or nulls
 * if setup hasn't been run yet. The runtime is built once and reused across
 * requests within this server process — matching the CLI's "resolve once"
 * behavior rather than rebuilding on every call.
 * @returns {{runtime: object|null, config: object|null, activeAgents: object[]|null}}
 */
function getRuntime() {
  const config = loadConfig();
  if (!config) return { runtime: null, config: null, activeAgents: null };

  if (!cachedRuntime) {
    cachedRuntime = createRuntime(config, { root: ROOT });
    cachedActiveAgents = cachedRuntime.activeAgents;
  }

  return { runtime: cachedRuntime, config, activeAgents: cachedActiveAgents };
}

const openRouterClient = new OpenRouterClient();
// Constructed once per server process, same lifetime/staleness contract as
// openRouterClient above (its apiKey is captured at construction time; a
// key saved via setProviderKey() after this module loads takes effect on
// the next process restart, matching openRouterClient's existing behavior
// — not a new limitation introduced here). Safe to construct unconditionally
// even with no ANTHROPIC_API_KEY set; its own methods throw a clear error if
// called without a key, same pattern as OpenRouterClient#chatCompletion.
const anthropicClient = new AnthropicClient();
// Same construction/staleness contract as anthropicClient above, for
// OPENAI_API_KEY (BYNGE Phase 2's second provider PR, sdk/OpenAIClient.js).
const openAIClient = new OpenAIClient();
// Same construction/staleness contract as anthropicClient/openAIClient
// above, for GOOGLE_AI_STUDIO_API_KEY (BYNGE Phase 2's third provider PR,
// sdk/GoogleClient.js).
const googleClient = new GoogleClient();
// Same construction/staleness contract as the three clients above, for
// XAI_API_KEY (BYNGE Phase 2's fourth and last provider PR, sdk/XaiClient.js).
const xaiClient = new XaiClient();
// OpenCode Zen (sdk/OpenCodeZenClient.js). Unlike every client above, this
// one is constructed with NO key requirement — Zen's /models endpoint and its
// free-model completions both work unauthenticated (verified live), so a
// keyless install still gets a working zero-cost tier. A key, when present,
// only raises free-tier rate limits or unlocks paid Zen models.
const openCodeZenClient = new OpenCodeZenClient();

/**
 * Resolves live models once per server process (cached), not once per
 * request.
 *
 * Two independent resolutions, because they have genuinely different key
 * requirements:
 *   - the paid role tiers, which need OPENROUTER_API_KEY (OpenRouter's
 *     /models is key-free but chat completions are not)
 *   - the `free` roster, which does NOT need any key: OpenRouter's ":free"
 *     variants and OpenCode Zen's "-free" models are both completable
 *     keyless (verified live)
 *
 * Returns true when EITHER resolved. This is what makes the zero-cost tier
 * usable on a fresh install with no credentials at all — previously this
 * function returned false unconditionally without an OpenRouter key, which
 * would have made selecting "Free" fail with "add an OpenRouter key" even
 * though the free tier needs none.
 * @param {object} runtime JECIRuntime instance.
 * @returns {Promise<boolean>} Whether any model resolution succeeded.
 */
async function ensureModelsResolved(runtime) {
  if (!modelsResolvedPromise) {
    modelsResolvedPromise = (async () => {
      let paidResolved = false;
      if (process.env.OPENROUTER_API_KEY) {
        await runtime.modelBroker.refreshFromOpenRouter(openRouterClient);
        paidResolved = true;
      }
      const freeResult = await runtime.modelBroker.refreshFreeModels(
        openRouterClient,
        openCodeZenClient
      );
      return paidResolved || freeResult.resolved;
    })().catch(err => {
      modelsResolvedPromise = null;
      throw err;
    });
  }
  return modelsResolvedPromise;
}

/** Forces the cached runtime to rebuild on next request (call after config changes). */
function resetRuntimeCache() {
  cachedRuntime = null;
  cachedActiveAgents = null;
  modelsResolvedPromise = null;
}

module.exports = {
  loadEnv,
  loadConfig,
  saveConfig,
  maskKey,
  setProviderKey,
  buildSystemPrompt,
  createRuntime,
  buildActiveAgentList,
  buildConfiguredAgentList,
  getRuntime,
  ensureModelsResolved,
  resetRuntimeCache,
  openRouterClient,
  anthropicClient,
  openAIClient,
  googleClient,
  xaiClient,
  openCodeZenClient,
};
