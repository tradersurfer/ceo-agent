import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
// Pure, dependency-free policy shared with tests (tests/ApiRequestGuard.test.js).
const { evaluateApiRequest } = require('./lib/apiRequestGuard');

/**
 * Request guard for the web dashboard's API routes (issue #127).
 *
 * The dashboard binds to 127.0.0.1, but that alone does not stop a web page
 * the operator visits from sending cross-site requests to it (CSRF), or a
 * rebinding DNS name from reading its responses. This rejects:
 *   - any Host that is not loopback or explicitly allowlisted
 *     (CEO_AGENT_ALLOWED_HOSTS) -- defeats DNS rebinding;
 *   - browser requests marked cross-site by Sec-Fetch-Site, or carrying a
 *     foreign Origin -- defeats CSRF, including text/plain "simple" POSTs;
 *   - JSON-route POSTs without Content-Type: application/json.
 *
 * /api/webhooks/* (Stripe, verified by signature) and /api/dispatch
 * (x-dispatch-secret, server-to-server) are exempt: they authenticate the
 * caller themselves and are legitimately called from other origins.
 */
export function middleware(request: NextRequest) {
  const decision = evaluateApiRequest({
    method: request.method,
    pathname: request.nextUrl.pathname,
    headers: {
      host: request.headers.get('host'),
      origin: request.headers.get('origin'),
      'sec-fetch-site': request.headers.get('sec-fetch-site'),
      'content-type': request.headers.get('content-type'),
    },
    allowedHosts: process.env.CEO_AGENT_ALLOWED_HOSTS,
  });
  if (!decision.allowed) {
    return NextResponse.json({ error: decision.reason }, { status: decision.status });
  }
  return NextResponse.next();
}

export const config = {
  matcher: '/api/:path*',
};
