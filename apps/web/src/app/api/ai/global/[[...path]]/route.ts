import { NextResponse } from 'next/server';

/**
 * Addresses the app no longer has. Only a page or app opened before that still calls them, so every one answers with
 * what such a client understands: reload. No sign-in is asked for and nothing is read.
 */
const outdated = (): NextResponse =>
  NextResponse.json({ error: 'PageSpace has been updated. Reload to continue.', code: 'client_outdated' }, { status: 410 });

export { outdated as GET, outdated as POST, outdated as PUT, outdated as PATCH, outdated as DELETE };
