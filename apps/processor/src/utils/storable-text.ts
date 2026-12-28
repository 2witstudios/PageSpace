/**
 * Error text that Postgres will accept.
 *
 * A parser's message can quote the file's own bytes (JSON.parse does), and
 * Postgres refuses two things that can be in them: a NUL, in `text` and
 * `jsonb`, and half a surrogate pair, in `jsonb`. The write that records the
 * failure then fails itself.
 */
export function toStorableText(text: string): string {
  // With the `u` flag \p{Surrogate} matches only unpaired surrogates.
  return text.replace(/\0/g, '').replace(/\p{Surrogate}/gu, '\uFFFD');
}

/**
 * The same error, safe to throw out of a pg-boss worker. pg-boss stores what a
 * handler throws as `jsonb` and does not await that write, so an error it
 * cannot store becomes an unhandled rejection and ends the process.
 */
export function toStorableError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(toStorableText(String(error)));
  const storable = new Error(toStorableText(error.message));
  storable.name = error.name;
  storable.stack = error.stack && toStorableText(error.stack);
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? Object.assign(storable, { code }) : storable;
}
