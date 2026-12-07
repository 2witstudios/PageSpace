/**
 * `@pagespace/lib/env-bridge` — the PURE decision core of the zero-trust bridge
 * between PageSpace and a user's own machine (a "local environment").
 *
 * Everything under this folder is I/O-free: no sockets, no filesystem, no
 * child processes, no clock, no `node:crypto`. Those are injected by the thin
 * adapters in the CLI daemon and in apps/web. Keeping the boundary here is what
 * makes every security decision exhaustively testable — see each module's
 * `__tests__` for its adversarial matrix.
 */
export * from './grant';
export * from './grant-args';
export * from './policy-types';
export * from './intersect-capabilities';
export * from './scrub-env';
export * from './confine-path';
export * from './classify-write';
export * from './access-level';
export * from './agent-exceptions';
export * from './always-ask';
export * from './decide-execution';
export * from './execution-request';
export * from './approval-scopes';
export * from './approval-subjects';
export * from './decide-approval';
export * from './approvals-file';
export { CMD_SHELLS, NESTED_SHELLS, POWERSHELL_SHELLS, SCRIPT_SHELLS, SEATBELT_SHELLS, UNREAD_SHELLS } from './shell-reader';
export { trimTrailing } from './path-text';
export * from './frame-codec';
export * from './pending-request';
export * from './bridge-session';
export * from './resolve-timeout';
export * from './decide-bind';
export * from './decide-env-reach';
export * from './decide-sign';
export * from './plan-local-provision';
export * from './enrollment';
export * from './challenge';
export * from './server-signing-key';
export * from './machine-signatures';
export * from './pty-channel';
