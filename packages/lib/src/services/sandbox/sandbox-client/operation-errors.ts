/** Thrown when a command exceeds the policy's per-run wall-clock cap. */
export class SandboxCommandTimeoutError extends Error {
  /** `started`: a machine of ours was running it when the time ran out. False when the connection had not opened, or on a person's own computer. */
  constructor(public readonly timeoutMs: number, public readonly started: boolean) {
    super(`Sandbox command timed out after ${timeoutMs}ms`);
    this.name = 'SandboxCommandTimeoutError';
  }
}

/** Thrown when a command's stdout/stderr exceeds the policy's output cap. */
export class SandboxOutputLimitError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Sandbox command output exceeded ${maxBytes} bytes`);
    this.name = 'SandboxOutputLimitError';
  }
}

const PRE_OPEN_DROP = Symbol.for('pagespace.sandbox.preOpenDrop');

export function asPreOpenDrop(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) {
    Object.defineProperty(error, PRE_OPEN_DROP, { value: true, enumerable: false, configurable: true });
  }
  return error;
}

export function wasDisconnectedBeforeStart(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[PRE_OPEN_DROP] === true;
}
