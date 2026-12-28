import { NextResponse } from 'next/server';

/** What someone reads when a sandbox's files cannot be opened again just yet, because nobody has credits to pay for it. */
export function filesLimitedResponse(nextAt: Date, now: Date = new Date()): NextResponse {
  const seconds = Math.max(1, Math.ceil((nextAt.getTime() - now.getTime()) / 1000));
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes < 60 ? `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : `${Math.ceil(minutes / 60)} ${minutes <= 60 ? 'hour' : 'hours'}`;
  return NextResponse.json(
    {
      error: `There are no credits to pay for this sandbox right now, so its files can only be reached now and then. You can try again in ${wait}. Your files are safe.`,
      reason: 'files_limited',
      nextAt: nextAt.toISOString(),
    },
    { status: 429, headers: { 'Retry-After': String(seconds) } },
  );
}
