/** drizzle 0.45 wraps driver errors; the Postgres SQLSTATE lives on `.cause`. */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const DEADLOCK_DETECTED = '40P01';

/**
 * Run a whole transaction again when Postgres picks it as a deadlock victim. Only for work that
 * rolls back completely and may simply be run again; any other error is rethrown at once.
 */
export async function retryOnDeadlock<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts || pgErrorCode(error) !== DEADLOCK_DETECTED) throw error;
    }
  }
}
