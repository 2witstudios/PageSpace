/**
 * One access level per computer (LEN-7), stored by PageSpace.
 *
 * The level is the single knob that replaced the three Desktop permission
 * switches and the "Operations PageSpace may request" checkboxes. It answers
 * one question about a computer — what an agent may do on it — with one of
 * three closed answers:
 *
 *   Files only   read and write files in the chosen folder; PageSpace signs
 *                file operations only.
 *   Ask me       the default. File operations run; every command and terminal
 *                waits for one click per new program.
 *   Full access  anything, without asking, except the short always-ask list
 *                (`always-ask.ts`).
 *
 * PageSpace derives its own list of what it will sign from the level
 * (`accessLevelOps`), stores the level on the computer's row, and sends it to
 * the machine as a signed update. The machine applies the lower of that level
 * and its own policy file: a policy file can LOWER the level for that computer
 * and never raise it (`effectiveAccessLevel` says which one won, for the
 * machine's audit line, its ack to the server, and the row the owner reads).
 *
 * Pure: plain data in, plain data out.
 */
import { z } from 'zod';
import type { GrantOp } from './grant';
import type { MachinePolicy } from './policy-types';

export const ACCESS_LEVELS = ['files_only', 'ask_me', 'full_access'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** The strict parser for a level as it arrives off the wire or out of a stored row; `null` for anything else. */
export const accessLevelSchema = z.enum(ACCESS_LEVELS);
export function parseAccessLevel(input: unknown): AccessLevel | null {
  const parsed = accessLevelSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** A computer created after this change starts at Ask me (founder's decision, 2026-12-04). */
export const DEFAULT_ACCESS_LEVEL: AccessLevel = 'ask_me';

const LEVEL_ORDER: Readonly<Record<AccessLevel, number>> = { files_only: 0, ask_me: 1, full_access: 2 };

/**
 * The lower of two levels — the one that allows the less (Files only, then
 * Ask me, then Full access). The machine uses it wherever it must never end
 * up higher than it was: on a new socket, and for an update that arrives out
 * of order.
 */
export function lowerAccessLevel(a: AccessLevel, b: AccessLevel): AccessLevel {
  return LEVEL_ORDER[a] <= LEVEL_ORDER[b] ? a : b;
}

/** The three words every surface uses, so the Desktop dialog, the settings rows and the chat card agree. */
export const ACCESS_LEVEL_LABELS: Readonly<Record<AccessLevel, string>> = {
  files_only: 'Files only',
  ask_me: 'Ask me',
  full_access: 'Full access',
};

/** One line on what each level lets an agent do — the sentence the consent dialog, the settings row and the pairing page show. */
export const ACCESS_LEVEL_SUMMARIES: Readonly<Record<AccessLevel, string>> = {
  files_only: 'Read and write files in the folder. Commands and terminals are not allowed.',
  ask_me: 'Read and write files, and run commands or open terminals once you approve each new program.',
  // Terminals are said apart: the always-ask list reads commands and file writes, never a terminal's input.
  full_access: 'Read and write files, run commands and open terminals without asking. A command the always-ask list recognizes still asks; a terminal is not examined.',
};

const FILE_OPS: readonly GrantOp[] = ['fs_read', 'fs_write'];
const COMMAND_OPS: readonly GrantOp[] = ['exec', 'pty_open'];

/**
 * The operations PageSpace will sign for a computer at this level — the
 * computer's `serverPolicy`, written from the level and never beside it.
 * File operations only for Files only; also commands and terminals for Ask me
 * and Full access (asking is the MACHINE's decision, not a refusal to sign).
 */
export function accessLevelOps(level: AccessLevel): GrantOp[] {
  return level === 'files_only' ? [...FILE_OPS] : [...FILE_OPS, ...COMMAND_OPS];
}

/** Whether a computer at `level` may run `op` at all (with or without asking). */
export function levelAllowsOp(level: AccessLevel, op: GrantOp): boolean {
  return accessLevelOps(level).includes(op);
}

/** What a computer actually does with commands once its level and its policy file are combined: a level, or `none` when nothing runs. */
export type EffectiveAccessLevel = AccessLevel | 'none';

/**
 * The level a computer EFFECTIVELY runs at: the lower of the level PageSpace
 * sent and what the machine's own policy pre-approves. The policy can only
 * narrow — a policy that lists commands runs them without a click only while
 * the level is Full access, and a policy that refuses commands outright takes
 * the computer down to Files only whatever the level says.
 *
 *   none         no policy, or mode `deny`: nothing runs.
 *   files_only   the level is Files only, or the policy refuses commands.
 *   ask_me       commands may run, and each one asks.
 *   full_access  commands run without a click.
 *
 * COMMANDS decide it, not terminals. A level answers what an agent can do on
 * a computer, and a command is the whole of that surface (a terminal is every
 * command at once, but only one more way to run them). A CLI policy that
 * lists `exec` and not `pty_open` runs commands silently at Full access, and
 * reporting that computer as "Ask me" would tell its owner that each command
 * waits for them while none does — the one lie that runs the unsafe way. So
 * the level follows `exec`, and a terminal that still asks is said beside it
 * (`terminalsStillAsk`).
 */
export function effectiveAccessLevel(level: AccessLevel, policy: MachinePolicy | null): EffectiveAccessLevel {
  if (policy === null || policy.mode === 'deny') return 'none';
  if (level === 'files_only') return 'files_only';
  // A policy in `ask` mode pre-approves nothing; in `allowlist` mode only what it lists.
  const commandsMayRun = policy.mode === 'ask' || policy.ops.includes('exec');
  if (!commandsMayRun) return 'files_only';
  // Never raise: at Ask me a policy that lists commands still asks for them.
  if (level !== 'full_access') return 'ask_me';
  return policy.ops.includes('exec') ? 'full_access' : 'ask_me';
}

/**
 * Whether opening a terminal still asks on this computer although commands do
 * not: Full access, commands pre-approved by the policy, `pty_open` not. The
 * daemon says so beside the effective level, so the owner is never surprised
 * by the one question a "Full access" computer can still put to them.
 */
export function terminalsStillAsk(level: AccessLevel, policy: MachinePolicy | null): boolean {
  if (policy === null || policy.mode === 'deny') return false;
  return effectiveAccessLevel(level, policy) === 'full_access' && !policy.ops.includes('pty_open');
}

/** The warning shown before a computer is put on, or left on, Full access — the same words on every surface. */
export const FULL_ACCESS_WARNING =
  'With Full access, an agent can run any command and open terminals on this computer without asking you. A COMMAND the short always-ask list recognizes still asks, every time: one that looks like deleting your home folder or the top of the disk, or a write into a credential folder such as ~/.ssh. That list reads commands and file writes only. Nothing typed into a terminal is examined, so anything can be run from one without a question. It is a seatbelt for common accidents and not a boundary.';
