type ErrorDetails = { name: string; message: string; code?: string; step?: string }

/**
 * An error for the log, without personal data. A failed query's own message lists its parameters, such
 * as the owner's email address, and Postgres' error carries the row's values beside its message.
 */
export function describeError(error: unknown): ErrorDetails {
  if (!(error instanceof Error)) return { name: 'NonError', message: 'something that is not an Error was thrown' }
  if ('params' in error) {
    const { cause } = error as { cause?: unknown }
    return cause ? describeError(cause) : { name: error.name, message: 'query failed' }
  }
  const { code, step } = error as { code?: unknown; step?: unknown }
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' && { code }),
    ...(typeof step === 'string' && { step }),
  }
}
