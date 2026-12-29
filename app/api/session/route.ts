import { NextResponse } from 'next/server';
const {
  ensureAdminToken,
  isAdminAuthenticated,
  canAutoIssueLoopbackSession,
  sessionCookieHeader,
  timingSafeEqualString,
  getAdminToken,
  MIN_TOKEN_LENGTH,
} = require('../../../lib/adminAuth');
const { isLoopbackHost } = require('../../../lib/apiRequestGuard');

function applySession(response: NextResponse, request: Request) {
  const token = ensureAdminToken();
  const host = request.headers.get('host');
  response.headers.set('Set-Cookie', sessionCookieHeader(token, { secure: !isLoopbackHost(host) }));
  return response;
}

/**
 * GET /api/session
 *
 * Reports whether the caller already has a dashboard session. On loopback,
 * a same-origin browser visit auto-issues the HttpOnly session cookie so
 * the local dashboard keeps working without a login form. Non-loopback
 * hosts must POST the admin token.
 */
export async function GET(request: Request) {
  ensureAdminToken();
  if (isAdminAuthenticated(request)) {
    return NextResponse.json({ authenticated: true });
  }
  if (canAutoIssueLoopbackSession(request)) {
    return applySession(NextResponse.json({ authenticated: true, issued: true }), request);
  }
  return NextResponse.json({ authenticated: false }, { status: 401 });
}

/**
 * POST /api/session  { token }
 * Exchanges the per-install admin token for an HttpOnly session cookie.
 */
export async function POST(request: Request) {
  ensureAdminToken();
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const provided = typeof body.token === 'string' ? body.token.trim() : '';
  const expected = getAdminToken();
  if (expected.length < MIN_TOKEN_LENGTH || !timingSafeEqualString(provided, expected)) {
    return NextResponse.json({ error: 'Invalid admin token.' }, { status: 401 });
  }
  return applySession(NextResponse.json({ authenticated: true }), request);
}
