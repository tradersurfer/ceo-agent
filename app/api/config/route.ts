import { NextResponse } from 'next/server';
const { readJsonBody } = require('../../../lib/requestLimits');
// Config, agent definitions and dispatch tasks are small; 64 KiB is ample.
const SMALL_JSON_LIMIT_BYTES = 64 * 1024;
const { loadConfig, saveConfig, maskKey, setProviderKey, resetRuntimeCache, getRuntime, ensureModelsResolved } = require('../../../lib/ceoAgentServer');
const { PROVIDERS, PROVIDER_IDS, ACTIVE_PROVIDER_IDS } = require('../../../lib/providers');
const { ALL_DEPARTMENTS, buildConnections, buildCatalog, buildFreeRoster, sanitizeDepartmentModelDefaults } = require('../../../lib/connectionsConfig');
const { verifyProviderKey } = require('../../../lib/providerKeyValidation');
const { CEO_MODES, DEFAULT_CEO_MODE } = require('../../../ceo-core/ceoModes');

async function buildConfigResponse(config: any) {
  const { runtime } = getRuntime();
  let catalog: Record<string, { flagship: unknown; efficient: unknown }> | null = null;
  if (runtime) {
    try {
      await ensureModelsResolved(runtime);
    } catch {
      // best-effort — connections/catalog still render with whatever resolved (or didn't)
    }
    catalog = buildCatalog(runtime.modelBroker);
  }

  const skills = runtime
    ? runtime.skillRegistry.list().map((skill: any) => ({
      name: skill.name,
      description: skill.description,
      inputSchema: skill.inputSchema,
    }))
    : [];

  return {
    configured: true,
    agentName: config.agentName,
    principalName: config.principalName,
    businessContext: config.businessContext,
    activeDepartments: config.activeDepartments,
    costMode: config.costMode,
    ceoMode: config.ceoMode || DEFAULT_CEO_MODE,
    // id+label+hint only (no thresholds) — relayed through this
    // already-fetched response so client components never need to
    // require() core/ceoModes.js directly into the client bundle, same
    // reasoning as `providers` below re: lib/providers.js and the
    // import.meta client-bundle break documented in ConnectionsView.tsx.
    ceoModes: Object.values(CEO_MODES).map((m: any) => ({ id: m.id, label: m.label, hint: m.hint })),
    departmentModelDefaults: config.departmentModelDefaults || {},
    connections: buildConnections(process.env, maskKey),
    activeProviderIds: ACTIVE_PROVIDER_IDS,
    // id+label only (no envVar) — relayed through this already-fetched
    // response so ConnectionsView.tsx never needs to require() lib/
    // providers.js directly into the client bundle. See ConnectionsView.tsx
    // for why that broke the dev-mode client bundle (import.meta parse
    // error from webpack's Fast-Refresh instrumentation on a pure-CommonJS
    // module with no import/export syntax of its own).
    providers: PROVIDERS.map((p: { id: string; label: string }) => ({ id: p.id, label: p.label })),
    catalog,
    freeRoster: buildFreeRoster(runtime.modelBroker),
    allDepartments: ALL_DEPARTMENTS,
    skills,
  };
}

export async function GET() {
  const config = loadConfig();
  if (!config) {
    return NextResponse.json({ configured: false });
  }
  return NextResponse.json(await buildConfigResponse(config));
}

export async function POST(request: Request) {
  // Bounded read (#139): never buffer an arbitrarily large body.
  const parsed = await readJsonBody(request, SMALL_JSON_LIMIT_BYTES);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body: Record<string, unknown> = parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body) ? parsed.body : {};

  const existing = loadConfig() || {};
  const activeDepartments = Array.isArray(body.activeDepartments)
    ? ['executive', ...(body.activeDepartments as string[]).filter((d: string) => ALL_DEPARTMENTS.includes(d))]
    : existing.activeDepartments || ['executive'];

  const config = {
    ...existing,
    agentName: typeof body.agentName === 'string' && body.agentName.trim() ? body.agentName.trim() : existing.agentName || 'CEO Agent',
    principalName: typeof body.principalName === 'string' ? body.principalName.trim() : existing.principalName || '',
    businessContext: typeof body.businessContext === 'string' ? body.businessContext.trim() : existing.businessContext || '',
    activeDepartments,
    // An omitted/invalid costMode keeps the EXISTING value (same rule as
    // ceoMode below). Previously any request without costMode -- e.g.
    // ConnectionsView's key-only save -- silently reset it to 'flagship'.
    costMode: body.costMode === 'efficient' || body.costMode === 'flagship'
      ? body.costMode
      : (existing.costMode || 'flagship'),
    // Unlike costMode above, an omitted/invalid ceoMode falls back to the
    // EXISTING config value, not always to the default — a caller that
    // POSTs only { ceoMode } (the chat chip toggle) must not silently
    // reset unrelated fields, and a caller that never mentions ceoMode at
    // all (e.g. SettingsView's save) must not silently reset this one.
    ceoMode: typeof body.ceoMode === 'string' && CEO_MODES[body.ceoMode]
      ? body.ceoMode
      : (existing.ceoMode || DEFAULT_CEO_MODE),
    departmentModelDefaults: sanitizeDepartmentModelDefaults(body.departmentModelDefaults, existing.departmentModelDefaults),
    createdAt: existing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // Provider keys are verified against the provider's own API BEFORE any
  // key is written. Two rules this block exists to enforce:
  //
  //  1. NOTHING is written unless it verifies. Previously any non-empty
  //     string was accepted and written to .env verbatim, which is the bug
  //     this fixes — the Connections tab reported "Saved." for "hello" and
  //     then failed at first chat call.
  //  2. A failure never destroys an existing key. On any rejection we
  //     return 400/502 and skip setProviderKey entirely, so a transient
  //     network error, a provider outage, or a 429 cannot blank out a key
  //     that is already working. Overwriting a good key with a bad one is
  //     the worst outcome this endpoint could produce.
  //
  // Keys are verified in sequence, not in parallel: a request normally
  // carries exactly one key, and sequential verification keeps the
  // "first invalid key wins" error message deterministic and avoids
  // several simultaneous outbound calls on save.
  //
  // Ordering: ALL submitted keys are verified first, and only then is the
  // config saved and any key written. Previously saveConfig() ran before
  // verification, so a request rejected with 400/502 still mutated config.
  const verifiedKeys: Array<[string, string]> = [];
  if (body.providerKeys && typeof body.providerKeys === 'object') {
    const submitted = body.providerKeys as Record<string, unknown>;
    const labels: Record<string, string> = Object.fromEntries(
      PROVIDERS.map((p: { id: string; label: string }) => [p.id, p.label])
    );

    for (const providerId of PROVIDER_IDS) {
      const key = submitted[providerId];
      if (typeof key !== 'string' || !key.trim()) continue;

      const result = await verifyProviderKey(providerId, key);
      if (!result.valid) {
        // Distinguish "we know this key is bad" from "we couldn't tell"
        // in the status code: 400 for a genuine auth/shape rejection, 502
        // for a provider/network problem, so a client can tell a bad key
        // from a flaky connection.
        const status = result.errorCode === 'invalid' ? 400 : 502;
        return NextResponse.json(
          {
            error: result.error,
            errorCode: result.errorCode,
            provider: providerId,
            providerLabel: labels[providerId] || providerId,
            // Explicit so the client can say "not saved" without inferring
            // it from the error text.
            saved: false,
          },
          { status }
        );
      }

      verifiedKeys.push([providerId, key.trim()]);
    }
  }

  saveConfig(config);
  for (const [providerId, key] of verifiedKeys) {
    try {
      setProviderKey(providerId, key);
    } catch {
      return NextResponse.json(
        { error: 'That key contains characters that cannot be stored.', errorCode: 'invalid', provider: providerId, saved: false },
        { status: 400 }
      );
    }
  }

  resetRuntimeCache();

  return NextResponse.json(await buildConfigResponse(config));
}
