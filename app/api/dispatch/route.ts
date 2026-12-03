import { NextResponse } from 'next/server';
const { readJsonBody } = require('../../../lib/requestLimits');
// Config, agent definitions and dispatch tasks are small; 64 KiB is ample.
const SMALL_JSON_LIMIT_BYTES = 64 * 1024;
import { isAuthorized, validateBody, buildTask, routeToAgent, checkRateLimit, rateLimitKey } from './handler';
const { getRuntime } = require('../../../lib/ceoAgentServer');

/**
 * POST /api/dispatch
 *
 * CEO Agent supervisor dispatch endpoint.
 * Core logic lives in handler.js (testable without Next.js).
 * Requires header:  x-dispatch-secret: <DISPATCH_SECRET>
 * Body: { agent, task_type, project, approved_by?, payload? }
 */
export async function POST(request: Request) {
  // Auth is checked BEFORE the main rate-limit bucket (issue #129), so
  // unauthenticated traffic can no longer exhaust the budget of authorized
  // dispatch callers. Failed attempts are throttled in their own bucket to
  // keep secret-guessing bounded.
  const provided = request.headers.get('x-dispatch-secret');
  if (!isAuthorized(provided, process.env.DISPATCH_SECRET)) {
    const failures = await checkRateLimit(rateLimitKey(request.headers, 'dispatch-auth-fail'));
    if (!failures.allowed) {
      return NextResponse.json({ error: 'Rate limit exceeded. Try again shortly.' }, { status: 429 });
    }
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rateLimit = await checkRateLimit(rateLimitKey(request.headers, 'dispatch'));
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: 'Rate limit exceeded. Try again shortly.' }, { status: 429 });
  }

  // Bounded read (#139): never buffer an arbitrarily large body.
  const parsed = await readJsonBody(request, SMALL_JSON_LIMIT_BYTES);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body: Record<string, unknown> = parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body) ? parsed.body : {};

  const validationError = validateBody(body);
  if (validationError) {
    return NextResponse.json({ error: validationError }, { status: 400 });
  }

  try {
    const task = buildTask(body as { agent: string; task_type: string; project: string; approved_by?: string; payload?: Record<string, unknown> });
    const { runtime } = getRuntime();
    const result = await routeToAgent(String(body.agent), task, runtime);
    return NextResponse.json({ supervisor: 'ceo_agent', ...result }, { status: 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: 'Dispatch failed', detail: message }, { status: 500 });
  }
}
