/**
 * LEN-36: what the socket route may audit about a failed approvals reconcile.
 *
 * A failed Drizzle query's `message` is `Failed query: <sql>\nparams: <params>`,
 * and the reconcile's params are the machine's program, folder and file paths.
 * The audit chain is tamper-evident and cannot be erased (Art 17), so only the
 * error's class and its Postgres SQLSTATE ever reach it — never the message.
 */
export function reconcileErrorDetails(error: unknown): { errorName: string; sqlState: string | null } {
  const errorName = error instanceof Error ? error.name : typeof error;
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const code = (cause !== null && typeof cause === 'object' && 'code' in cause ? (cause as { code: unknown }).code : undefined) ?? (error !== null && typeof error === 'object' && 'code' in error ? (error as { code: unknown }).code : undefined);
  return { errorName, sqlState: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null };
}

