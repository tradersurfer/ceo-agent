import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
// Pure, dependency-free policy shared with tests.
const { evaluateApiRequest } = require('./lib/apiRequestGuard');

/**
 * Request guard for the web dashboard's API routes (issue #127).
 *
 * Rejects:
 *   - any Host that is not loopback or explicitly allowlisted
 *     (CEO_AGENT_ALLOWED_HOSTS) -- defeats DNS rebinding;
 *   - browser requests marked cross-site by Sec-Fetch-Site, or carrying a
 *     foreign Origin -- defeats CSRF, including text/plain "simple" POSTs;
 *   - JSON-route POSTs without Content-Type: application/json.
 *
 * Authentication itself is enforced in the Node route handlers
 * (`lib/requireAdmin.js`) because the admin-token check needs Node crypto.
 * /api/webhooks/* (Stripe signature) and /api/dispatch (dispatch secret)
 * authenticate callers themselves and are exempt from this Host/CSRF guard.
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
