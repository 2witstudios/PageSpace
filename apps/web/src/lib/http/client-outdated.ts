import { NextResponse } from 'next/server';

/** The answer to a call that only a page or app opened before an update still makes: such a client asks for a reload. */
export const clientOutdated = (): NextResponse =>
  NextResponse.json({ error: 'PageSpace has been updated. Reload to continue.', code: 'client_outdated' }, { status: 410 });
