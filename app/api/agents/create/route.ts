import { NextResponse } from 'next/server';
const { readJsonBody } = require('../../../../lib/requestLimits');
// Config, agent definitions and dispatch tasks are small; 64 KiB is ample.
const SMALL_JSON_LIMIT_BYTES = 64 * 1024;
const path = require('path');
const { loadConfig, saveConfig, resetRuntimeCache } = require('../../../../lib/ceoAgentServer');
const { validateCustomAgentInput, buildCustomAgentEntry } = require('../../../../lib/customAgents');
const AgentRegistry = require('../../../../sdk/AgentRegistry');

export async function POST(request: Request) {
  const config = loadConfig();
  if (!config) {
    return NextResponse.json({ error: 'Run setup first (npm run setup) before adding agents.' }, { status: 400 });
  }

  // Bounded read (#139): never buffer an arbitrarily large body.
  const parsed = await readJsonBody(request, SMALL_JSON_LIMIT_BYTES);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body: Record<string, unknown> = parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body) ? parsed.body : {};

  const registry = new AgentRegistry(path.join(process.cwd(), 'registry', 'agent-registry.json'));
  const builtinIds = registry.listAgents().map((a: any) => a.id);
  const customIds = Array.isArray(config.customAgents) ? config.customAgents.map((a: any) => a.id) : [];
  const existingIds = [...builtinIds, ...customIds];

  const validated = validateCustomAgentInput(body, existingIds);
  if (!validated.valid) {
    const isDuplicate = validated.errors.some((e: string) => e.includes('already exists'));
    return NextResponse.json({ error: 'Validation failed', details: validated.errors }, { status: isDuplicate ? 409 : 400 });
  }

  const entry = buildCustomAgentEntry(validated);
  const nextConfig = {
    ...config,
    customAgents: [...(Array.isArray(config.customAgents) ? config.customAgents : []), entry],
    updatedAt: new Date().toISOString(),
  };
  saveConfig(nextConfig);
  resetRuntimeCache();

  return NextResponse.json({
    created: true,
    agent: { id: entry.id, name: entry.name, title: entry.title, department: entry.department, reportsTo: entry.reports_to },
  }, { status: 201 });
}
