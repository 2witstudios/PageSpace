/**
 * Whether a call that finished says, in its result, that it did not work: a
 * refusal (`success: false`) or a command that exited with an error. Returns
 * the few words a one-line summary has room for, or null.
 */
export function reportedFailure(output: Record<string, unknown> | null): string | null {
  if (output === null) return null;
  if (typeof output.exitCode === 'number' && output.exitCode !== 0) return `Exit code ${output.exitCode}`;
  return output.success === false ? 'Failed' : null;
}
