import { NextResponse } from 'next/server';
import { resolveDispatchPrincipal, callerMayDispatch, validateBody, buildTask, routeToAgent, checkRateLimit, rateLimitKey } from './handler';
const { getRuntime } = require('../../../lib/ceoAgentServer');

/**
 * POST /api/dispatch
 *
 * CEO Agent supervisor dispatch endpoint.
 * Core logic lives in handler.js (testable without Next.js).
 * Requires header:  x-dispatch-secret: <DISPATCH_SECRET>
 * Body: { agent, task_type, project, payload?, approval_token? }
 * `approved_by` in the body is ignored; the authenticated caller id is used.
 */
export async function POST(request: Request) {
  // Auth is checked BEFORE the main rate-limit bucket (issue #129), so
  // unauthenticated traffic can no longer exhaust the budget of authorized
  // dispatch callers. Failed attempts are throttled in their own bucket to
  // keep secret-guessing bounded.
  const provided = request.headers.get('x-dispatch-secret');
  const principal = resolveDispatchPrincipal(provided);
  if (!principal) {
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

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const validationError = validateBody(body);
  if (validationError) {
    return NextResponse.json({ error: validationError }, { status: 400 });
  }

  if (!callerMayDispatch(principal, { agent: String(body.agent), taskType: String(body.task_type) })) {
    return NextResponse.json({ error: 'Caller is not scoped for this agent or task type.' }, { status: 403 });
  }

  try {
    const task = buildTask(
      body as { agent: string; task_type: string; project: string; payload?: Record<string, unknown>; approval_token?: string },
      principal,
    );
    const { runtime } = getRuntime();
    const result = await routeToAgent(String(body.agent), task, runtime);
    return NextResponse.json({ supervisor: 'ceo_agent', ...result }, { status: 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: 'Dispatch failed', detail: message }, { status: 500 });
  }
}
