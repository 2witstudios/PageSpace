/** A short identifier, or null: error names and codes are fixed words, never file data. */
export const identifier = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : null;

/** What `pg` says when a connection is lost or cannot be made; these errors carry no code. */
const CONNECTION_MESSAGES = [
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Connection terminated',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error and is not queryable',
];

/**
 * A database error in words safe to log and to show on /health: its code, one
 * of pg's own fixed messages, or its name. Never any other message, which can
 * quote a connection string, a host or a job's contents.
 */
export function databaseErrorLabel(error: unknown): string {
  const { code, message, name } = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const known = typeof message === 'string' && CONNECTION_MESSAGES.find((text) => message.startsWith(text));
  return identifier(code) ?? (known || identifier(name)) ?? 'unnamed error';
}
