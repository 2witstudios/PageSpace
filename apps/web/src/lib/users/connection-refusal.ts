/**
 * The server's text when a connection or block change was refused with 409: the
 * connection changed first, or is not this person's to change. Null for any other
 * error. The lists on screen are then stale, so callers show this and reload them
 * instead of suggesting a retry. Read structurally, so a mocked fetch layer works too.
 */
export function connectionRefusal(error: unknown): string | null {
  if (!(error instanceof Error) || !('status' in error) || error.status !== 409) return null;
  return error.message;
}
