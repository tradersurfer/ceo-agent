const { NextResponse } = require('next/server');
const { isAdminAuthenticated, unauthorizedResponse } = require('./adminAuth');

/**
 * Returns a 401 NextResponse when the dashboard caller is not authenticated,
 * otherwise null so the route can continue.
 * @param {Request} request
 * @returns {import('next/server').NextResponse | null}
 */
function requireAdmin(request) {
  if (isAdminAuthenticated(request)) return null;
  return NextResponse.json(unauthorizedResponse(), { status: 401 });
}

module.exports = { requireAdmin };
