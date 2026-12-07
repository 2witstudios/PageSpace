/**
 * Durable, scoped approvals — the pure matcher (GA wave 2, leaf 2).
 *
 * WHAT AN APPROVAL IS FOR. Before this wave the daemon remembered an `ask`
 * answer under `(userId, sessionId, op)`: approving `git status` silently
 * authorized every later `exec` in that session, unseen, and a new chat asked
 * again. Both halves were wrong. An approval is now keyed on
 *
 *     (envId, userId, op, subject)
 *
 * where the SUBJECT is the thing the owner actually looked at: for `exec`, the
 * resolved program (`exec:/usr/bin/git`); for `fs_read` and an ordinary
 * `fs_write`, the policy root the paths resolve inside (`root:/home/u/proj`);
 * for an fs_write the classifier escalated, the specific FILE
 * (`file:/home/u/proj/.git/hooks/pre-commit`, hardening A3) — approving one
 * git hook must never cover every future write under that root. Never a
 * session. Approving `git status` covers `git push` from a new chat tomorrow
 * and does NOT cover `rm -rf`.
 *
 * `sh -c <script>`. The bash tool always sends `sh -c "<command line>"`, so
 * the program is not `sh` — it is every program the script names. The lexer
 * below (`shellCommandWords`) splits the script on the shell's list and pipe
 * operators, drops env assignments, wrappers and control keywords, and keys
 * on EACH command word. A script is covered only when EVERY word is.
 *
 * A COMMAND WHOSE PROGRAMS CANNOT BE PINNED (LEN-4). `xargs`, `sudo`,
 * `find -exec`, a program the machine cannot resolve: none of these can be
 * attributed to a program name, so no PROGRAM subject exists for them. Such a
 * request gets exactly one subject (`exact:<digest>`, `exactCommandSubject`)
 * digested over its exact normalized command and arguments, the resolved
 * folder it runs in and its scrubbed environment (LEN-25), canonically
 * encoded: the identical line in the same folder with the same environment
 * runs again with no prompt; a line that differs by one byte, or the same
 * line in another folder or with another environment, asks. That is strictly
 * NARROWER than a program subject. The digest needs a hash primitive
 * (`ApprovalMatchDeps.hashCommand`); without one the request has no subject
 * and is asked every time.
 *
 * AN INDIRECT COMMAND IS NEVER REMEMBERED (LEN-25). A line whose effect is not
 * on the line — `eval`, `source` or `.`, command or process substitution
 * (quoted or not), a program run by a path (`./scripts/test.sh`,
 * `/opt/tool`) rather than a name, a nested shell, a variable or quoted
 * command word — gets NO subject, even an exact one, and is asked every time
 * (`isIndirectCommand`). Otherwise approving `sh -c 'eval "$(cat cmd.txt)"'`
 * once would let the agent rewrite `cmd.txt` and run anything under that
 * approval. Anything the lexer cannot read counts as indirect: unsure means
 * ask. Indirection is decided FIRST, with one reader for both paths: a
 * direct exec is read as one simple command of a script (`readExec`), its
 * wrappers (`env`, `nice -n 5`, `timeout -s KILL 5`, …) looked through with
 * their option values consumed — an option the table cannot read is
 * indirect — so `env bash -c …` and `/opt/tool` are never remembered, and a
 * wrapper or runner (`sudo`, `xargs`) is never itself the program. Only a
 * shell named by PATH or living in `/bin` or `/usr/bin` has its `-c` script
 * read; a shell anywhere else is a program run by a path.
 *
 * THE `chat` SCOPE. The chat card's main button remembers an answer for the
 * current chat. That is the `chat` scope: held by the daemon process like
 * `session`, and bound to ONE conversation (`DurableApproval.conversationId`)
 * so it covers the same program from that chat and no other. A `session`
 * approval (the terminal prompt's "until this daemon stops") carries no
 * conversation and covers every chat, as before.
 *
 * Fail closed, by construction: an unresolvable subject is `ask`; an
 * approvals file with ANY defect parses to `null` (empty), never partially.
 *
 * Pure: the program resolver, the command hash and the clock are injected;
 * there is no I/O here. Consulted by `decideExecution` AFTER `confinePath` and
 * `scrubEnv`, so a match is against the normalised request and a retargeted
 * symlink cannot ride an old approval.
 */
import { z } from 'zod';
import { canonicalizeArgs, GRANT_OPS, type Grant, type GrantOp, type HashBytes } from './grant';
import type { NormalizedRequest } from './decide-execution';
import { sensitiveWrites } from './classify-write';

export const APPROVAL_SCOPES = ['once', 'chat', 'session', '30d', 'until_revoked'] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];
/** The default where nothing else is chosen: the terminal prompt and the server route. */
export const DEFAULT_APPROVAL_SCOPE: ApprovalScope = '30d';
/**
 * The scopes the TERMINAL prompt offers — exactly what it offered before the
 * chat card's "remember for this chat" existed (`chat` is the card's own).
 */
export const TERMINAL_APPROVAL_SCOPES = ['once', 'session', '30d', 'until_revoked'] as const satisfies readonly ApprovalScope[];
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** The scopes that reach `~/.pagespace/env-approvals.json`; `once` is never remembered, `chat` and `session` live in the daemon process only. */
export const DURABLE_APPROVAL_SCOPES = ['30d', 'until_revoked'] as const satisfies readonly ApprovalScope[];
export type DurableApprovalScope = (typeof DURABLE_APPROVAL_SCOPES)[number];

export function isDurableScope(scope: ApprovalScope): scope is DurableApprovalScope {
  return (DURABLE_APPROVAL_SCOPES as readonly ApprovalScope[]).includes(scope);
}

/** When an approval of `scope` granted at `now` stops covering; `null` = no expiry of its own. */
export function approvalExpiry(scope: ApprovalScope, now: number): number | null {
  return scope === '30d' ? now + THIRTY_DAYS_MS : null;
}

/**
 * One row of the approvals file (or of the daemon's in-memory chat and session
 * sets). `approvalId` is shared by every subject row one click produced, so
 * the server can revoke "that approval" by the id it knows (the challenge id).
 */
export interface DurableApproval {
  readonly approvalId: string;
  readonly envId: string;
  readonly userId: string;
  readonly op: GrantOp;
  /**
   * `exec:<resolved program>`, `builtin:<name>`, `exact:<digest>` (LEN-4: one
   * exact command line in one folder with one environment, LEN-25), `root:<policy root>`, or `file:<path>` for a
   * sensitive write (A3).
   */
  readonly subject: string;
  readonly scope: ApprovalScope;
  /**
   * The ONE conversation a `chat`-scoped approval covers. Absent for every
   * other scope: a program approved from the terminal covers every chat.
   */
  readonly conversationId?: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
}

export interface ApprovalMatchDeps {
  /** The daemon's PATH walk (`command-resolver.ts`): absolute path of a program, or `null`. */
  readonly resolveArgv0: (name: string) => string | null;
  /** The machine policy's roots — the subjects of file operations. */
  readonly roots: readonly string[];
  /**
   * The digest behind an `exact:` subject (LEN-4). Omitted ⇒ a command whose
   * programs cannot be pinned gets NO subject and is asked about every time.
   */
  readonly hashCommand?: HashBytes;
  /**
   * The mode a file already has, for deciding whether an `fs_write` is
   * sensitive and therefore keyed on the FILE rather than the root. The same
   * (memoised) probe `decideExecution` classifies with, so the subject and the
   * escalation can never disagree about one request. See `classify-write.ts`.
   */
  readonly statMode?: (path: string) => number | null;
  /**
   * The owner's home directory, in the same form as the request's paths. It
   * decides whether a write hits the always-ask credential folders (LEN-9),
   * so the SUBJECT a credential write is keyed on (the file) agrees with the
   * escalation. Omitted ⇒ that rule is not decided here either.
   */
  readonly homedir?: string | null;
}

export type ApprovalMatch = 'covered' | 'ask' | 'expired';

// ---- shell lexing -----------------------------------------------------------

export const SCRIPT_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
/** The POSIX-like shells whose `-c` script the always-ask seatbelt reads: `SCRIPT_SHELLS` and `fish`. */
export const SEATBELT_SHELLS: ReadonlySet<string> = new Set([...SCRIPT_SHELLS, 'fish']);
/** PowerShell, by every name the seatbelt reads its `-c`/`-Command` script under. */
export const POWERSHELL_SHELLS: ReadonlySet<string> = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
/** cmd.exe, by every name the seatbelt reads its `/c`/`/k` line under. */
export const CMD_SHELLS: ReadonlySet<string> = new Set(['cmd', 'cmd.exe']);
/**
 * Shells the seatbelt does NOT read a script for, but that still run any text they
 * are handed: to the approval reader they are nested shells like any other, so
 * one remembered `tcsh -c 'ls'` cannot cover `tcsh -c '<anything>'` (LEN-38
 * review). Includes the Windows names of POSIX shells (Git Bash, MSYS).
 */
export const UNREAD_SHELLS: ReadonlySet<string> = new Set(['csh', 'tcsh', 'mksh', 'ash', 'yash', 'rbash', 'nu', 'elvish', 'xonsh', 'bash.exe', 'sh.exe', 'pwsh-preview']);
/**
 * Every shell this module knows by name: the one constant both readers share
 * (LEN-38). The approval reader treats every name here as a nested shell
 * (indirect, never remembered), except a system POSIX shell at the top of a
 * direct exec, whose `-c` script it reads for programs. The seatbelt reads the
 * script handed to the shells of the first three sets above, and treats a
 * here-document fed to any of them as a script. Add a shell to one of the four
 * sets and both readers see it.
 */
export const NESTED_SHELLS: ReadonlySet<string> = new Set([...SEATBELT_SHELLS, ...POWERSHELL_SHELLS, ...CMD_SHELLS, ...UNREAD_SHELLS]);
const BUILTINS = new Set(['cd', 'echo', 'export', 'pwd', 'true', 'false', 'test', '[', 'set', 'unset', 'printf', 'read', 'exit', 'return', 'shift', 'wait', 'type', 'alias', 'umask', 'ulimit', 'trap', 'hash', 'times', 'getopts', 'let', 'local', 'readonly', ':']);
/**
 * The directories a shell named by PATH is trusted from (`/bin/sh -c …` reads
 * like `sh -c …`). A shell anywhere else is a program run by a path: the file
 * can be anything, so the line is indirect.
 */
const SYSTEM_SHELL_DIRS = new Set(['/bin', '/usr/bin']);
const ENV_NAME = /^[A-Za-z_]\w*$/;

/**
 * Variables that change WHICH program a name runs (`PATH`) or what it loads
 * before its own code (`LD_*`, `DYLD_*`; `BASH_ENV`/`ENV` for a shell). With one
 * of them set, the name on the line no longer says what runs, so the line is
 * indirect — whether set by a leading assignment, by `env NAME=…`, or in the
 * request's own environment.
 */
function redirectsProgram(name: string): boolean {
  return name === 'PATH' || name === 'BASH_ENV' || name === 'ENV' || name.startsWith('LD_') || name.startsWith('DYLD_');
}
const INTEGER = /^[-+]?\d+$/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
/** Control keywords that precede a command on the same segment. */
const PRECEDING_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '(']);
/** Segments that are pure syntax, not commands. */
const BARE_KEYWORDS = new Set(['fi', 'done', 'esac', 'then', 'else', 'do', '}', ')']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Trim every trailing character that is in `chars`, by a backwards walk —
 * never a `[…]+$` regex, which is polynomial on a long run of the character
 * (CodeQL js/polynomial-redos on #2583; the script is agent-supplied).
 */
export function trimTrailing(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1] as string)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function basename(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? path : path.slice(index + 1);
}

/**
 * Split a script into command segments on `; && || | & \n`, honouring quotes
 * and backslashes. In `strict` mode (the approval SUBJECTS — what a remembered
 * approval may cover) any substitution ⇒ `null`, because a script that runs
 * something the lexer cannot see must never be covered by a program approval.
 * A recognizer that must not MISS a command because of substitution elsewhere
 * in the script (the always-ask seatbelt) lexes with `strict: false`, where
 * the substitution characters are kept as ordinary word characters.
 */
function splitSegments(script: string, strict = true): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] as string;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < script.length) {
        current += ch + script[i + 1];
        i += 1;
        continue;
      }
      // Double quotes do NOT stop substitution (Codex P1 on #2583): `"$(…)"`,
      // `"\`…\`"` and `"${…}"` run commands exactly as they would unquoted, so
      // they are opaque here too. Single quotes are literal (POSIX).
      if (quote === '"' && (ch === '`' || (ch === '$' && (script[i + 1] === '(' || script[i + 1] === '{'))) && strict) return null;
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      current += ch + script[i + 1];
      i += 1;
      continue;
    }
    const substitutes = ch === '`' || (ch === '$' && (script[i + 1] === '(' || script[i + 1] === '{')) || ((ch === '<' || ch === '>') && script[i + 1] === '(');
    if (substitutes && strict) return null;
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    // `2>&1`, `>&2`, `<&0`: a duplicated descriptor, not a background operator.
    if (ch === '&' && (script[i - 1] === '>' || script[i - 1] === '<')) {
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  segments.push(current);
  return segments;
}

/** Whitespace-separated words of one segment, quotes kept on the word so a quoted command word is detectable. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (current.length > 0) out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** A wrapper whose options could not be read: the command it runs is unknown, so the line is indirect. */
const UNREADABLE = 'unreadable' as const;
type Unreadable = typeof UNREADABLE;

const SIGNAL = /^\w+$/;

/**
 * One wrapper option the table below can read: `flags` take no value;
 * `valued` take one, as the next word (`-n 5`), glued to a short option
 * (`-n5`) or after `=` on a long one (`--adjustment=5`).
 */
interface WrapperOptions {
  readonly flags: readonly string[];
  readonly valued: readonly { readonly short?: string; readonly long?: string; readonly valid: { test(value: string): boolean } }[];
  /** `nice -5`: a bare negative number is an adjustment. */
  readonly bareNumber?: boolean;
}

const WRAPPER_OPTIONS: Readonly<Record<string, WrapperOptions>> = {
  // `env -i` / `env -` / `env -u PATH` change how env LOOKS UP the program (a
  // default search path, not the daemon's PATH), so the name on the line no
  // longer pins the binary that runs: they are not in the table (unreadable →
  // indirect). `-u` of a variable that does not steer lookup is read.
  env: { flags: [], valued: [{ short: '-u', long: '--unset', valid: { test: (name) => ENV_NAME.test(name) && !redirectsProgram(name) } }] },
  nice: { flags: [], valued: [{ short: '-n', long: '--adjustment', valid: INTEGER }], bareNumber: true },
  timeout: {
    flags: ['--preserve-status', '--foreground', '-v', '--verbose'],
    valued: [
      { short: '-s', long: '--signal', valid: SIGNAL },
      { short: '-k', long: '--kill-after', valid: DURATION },
    ],
  },
  time: { flags: ['-p'], valued: [] },
  command: { flags: ['-p'], valued: [] },
  nohup: { flags: [], valued: [] },
  builtin: { flags: [], valued: [] },
};

/** How many words the option at `tokens[index]` takes (itself and its value), or 0 when it cannot be read. */
function optionWidth(options: WrapperOptions, tokens: readonly string[], index: number): number {
  const token = tokens[index] as string;
  if (options.flags.includes(token)) return 1;
  if (options.bareNumber === true && /^-\d+$/.test(token)) return 1;
  for (const { short, long, valid } of options.valued) {
    if (token === short || token === long) {
      const value = tokens[index + 1];
      return value !== undefined && valid.test(value) ? 2 : 0;
    }
    if (long !== undefined && token.startsWith(`${long}=`)) return valid.test(token.slice(long.length + 1)) ? 1 : 0;
    if (short !== undefined && token.startsWith(short) && token.length > short.length) return valid.test(token.slice(short.length)) ? 1 : 0;
  }
  return 0;
}

/**
 * The index of the command word after one wrapper's options (`tokens[start]`
 * is the first word after the wrapper), consuming each supported option's
 * VALUE too — `nice -n 5 ./x` runs `./x`, not `5` — or `unreadable` for an
 * option the table does not know (`env -S`, `env -C`, `nice -q`, …).
 */
function afterWrapperOptions(wrapper: string, tokens: readonly string[], start: number): number | Unreadable {
  const options = WRAPPER_OPTIONS[wrapper];
  if (options === undefined) return UNREADABLE;
  let index = start;
  for (;;) {
    const token = tokens[index];
    // `env -` is `env -i`: it clears the environment, so it is unreadable like `-i`.
    if (wrapper === 'env' && token === '-') return UNREADABLE;
    if (token === undefined || !token.startsWith('-') || token === '-') break;
    if (token === '--') {
      index += 1;
      break;
    }
    const width = optionWidth(options, tokens, index);
    if (width === 0) return UNREADABLE;
    index += width;
  }
  // `timeout` takes its DURATION before the command.
  if (wrapper === 'timeout') {
    const duration = tokens[index];
    if (duration === undefined || !DURATION.test(duration)) return UNREADABLE;
    index += 1;
  }
  return index;
}

/** Words after which the next word is the command: a wrapper we look through (its options read by `afterWrapperOptions`). */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin']);

/**
 * The command a simple command's words run, from its command word on, after
 * the env assignments (`assignments`: a shell segment may start with them; a
 * direct exec may not) and the wrappers that precede it — `null` when nothing
 * runs (`env` alone), `unreadable` when a wrapper's options cannot be read or
 * an assignment redirects what runs (`PATH=/x git`, `redirectsProgram`).
 */
function stripWrappers(tokens: readonly string[], assignments: boolean): string[] | null | Unreadable {
  let index = 0;
  let assigning = assignments;
  for (;;) {
    const token = tokens[index];
    if (token === undefined) break;
    if (assigning && ENV_ASSIGNMENT.test(token)) {
      if (redirectsProgram(token.slice(0, token.indexOf('=')))) return UNREADABLE;
      index += 1;
      continue;
    }
    // `\env` is `env` with alias lookup suppressed: the same wrapper.
    const wrapper = token.startsWith('\\') ? token.slice(1) : token;
    if (WRAPPERS.has(wrapper)) {
      const next = afterWrapperOptions(wrapper, tokens, index + 1);
      if (next === UNREADABLE) return UNREADABLE;
      index = next;
      // `env FOO=1 git`: assignments are env's own operands.
      assigning = assignments || wrapper === 'env';
      continue;
    }
    break;
  }
  const command = tokens.slice(index);
  return command.length === 0 ? null : command;
}

/**
 * The words of one simple command from its command word on — after the
 * control keywords, env assignments and wrappers that precede it — or `null`
 * when the segment runs no program (pure syntax, `for x in …`, assignments
 * only), or `unreadable`. The same `stripWrappers` reads a direct exec, so what
 * an approval is keyed on and what it refuses to remember read the same word
 * on both paths.
 */
function segmentCommand(segment: string): string[] | null | Unreadable {
  let tokens = words(segment.trim());
  // Grouping and control keywords that precede the command on this segment.
  while (tokens.length > 0) {
    const head = tokens[0] as string;
    if (PRECEDING_KEYWORDS.has(head)) {
      tokens = tokens.slice(1);
      continue;
    }
    // `(cmd` / `!cmd` without a space. NOT `{cmd`: `{` groups only as a word of its own, and glued
    // to a word it is brace expansion (`{bash,run.sh}` runs `bash run.sh`), which the command-word
    // allowlist must see intact.
    if ((head.startsWith('(') || head.startsWith('!')) && head.length > 1) {
      tokens = [head.slice(1), ...tokens.slice(1)];
      continue;
    }
    break;
  }
  // Trailing `)` / `}` on the last word, or as its own word.
  tokens = tokens.filter((token) => !BARE_KEYWORDS.has(token)).map((token) => trimTrailing(token, ')}')).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  // `for x in …` names no program on its own segment; `case` is opaque (handled below).
  if (tokens[0] === 'for' || tokens[0] === 'select' || tokens[0] === 'function') return null;
  // Env assignments and wrappers, repeatedly (`env FOO=1 nohup git …`).
  return stripWrappers(tokens, true);
}

/**
 * The command word of every simple command in a shell script, in order —
 * or `null` when any part of it cannot be attributed to a program name.
 * Conservative on purpose: this decides what a durable approval COVERS, so
 * "I am not sure" must mean "ask", never "assume".
 */
export function shellCommandWords(script: string): string[] | null {
  const reading = readScript(script);
  return reading === INDIRECT ? null : reading;
}

/**
 * The words of every simple command in a shell script, quoted words included
 * with their quotes. Unlike `shellCommandWords` this never answers "unknown":
 * it is for RECOGNIZERS that must not miss a command (the always-ask
 * seatbelt), never for deciding what a remembered approval covers.
 */
export function shellScriptCommands(script: string): string[][] {
  return (splitSegments(script, false) ?? []).map((segment) => words(segment.trim())).filter((tokens) => tokens.length > 0);
}

// ---- subjects ---------------------------------------------------------------

function isInsideRoot(path: string, root: string): boolean {
  const base = trimTrailing(root, '/');
  return path === base || path.startsWith(`${base}/`);
}

function programSubject(name: string, deps: ApprovalMatchDeps): string | null {
  if (BUILTINS.has(name)) return `builtin:${name}`;
  const resolved = deps.resolveArgv0(name);
  return resolved === null ? null : `exec:${resolved}`;
}

/**
 * What one `exact:` subject is digested over (LEN-25): the request's
 * normalized `cmd` and `args`, the resolved working directory it runs in and
 * its (scrubbed) environment — canonically encoded, so the order the
 * variables arrive in does not matter. The same line in another folder, or
 * with another environment, can run something else (`./x` is a different
 * file there; `PATH` picks a different program), so it is a different
 * subject and asks. The limits (`timeoutMs`, `maxBytes`) are not part of it:
 * they never change what runs.
 */
function exactCommand(request: Pick<NormalizedRequest, 'cmd' | 'args' | 'cwd' | 'env'>): { readonly cmd: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> } {
  return { cmd: request.cmd ?? '', args: [...(request.args ?? [])], cwd: request.cwd, env: { ...request.env } };
}

/** The subject that covers exactly one command line in one folder with one environment: `exact:` plus the digest of its canonical bytes. */
export function exactCommandSubject(request: Pick<NormalizedRequest, 'cmd' | 'args' | 'cwd' | 'env'>, hashCommand: HashBytes): string {
  return `exact:${hashCommand(canonicalizeArgs(exactCommand(request)))}`;
}

/** The `-c <script>` a shell is driven with, or `undefined` for any other way of driving it (a script FILE, stdin, extra arguments). */
function shellScript(args: readonly string[]): string | undefined {
  if (args.length !== 2) return undefined;
  return args[0] === '-c' || args[0] === '-lc' || args[0] === '-ec' ? args[1] : undefined;
}

// ---- indirection (LEN-25) ---------------------------------------------------

/**
 * Command words that run text the line does not contain — `eval`, `source`
 * and `.` read it from a string or a file; a nested shell, `su` and `watch`
 * hand a string to a shell; `case` hides its branches from the lexer.
 *
 * Every shell in `NESTED_SHELLS` is here (LEN-38): `fish`, PowerShell, cmd.exe
 * and the shells the seatbelt cannot read, as well as `SCRIPT_SHELLS`. Only a system POSIX shell's `-c`
 * script is read for its programs (`isSystemShell`); any other shell would be
 * keyed as an ordinary program, so one remembered `fish -c 'ls'` would cover
 * every later `fish -c '<anything>'`. Because a runner's every argument is
 * checked against this set (`isRunnerTargetIndirect`), a runner line that merely
 * mentions a shell's name (`xargs grep -l cmd`) is indirect too: fail closed.
 */
const INDIRECT_COMMANDS = new Set(['eval', 'source', '.', 'su', 'watch', 'case', ...NESTED_SHELLS]);
/**
 * Programs that run another program named somewhere in their arguments. They
 * are never the program an approval is keyed on: a program approval of
 * `stdbuf` would cover `stdbuf -oL bash -c '<anything>'`. At most their exact
 * line is remembered, and only when no argument could be an unpinned
 * program (`isRunnerTargetIndirect`).
 */
const RUNNERS = new Set([
  'xargs', 'sudo', 'doas', 'exec',
  'parallel', 'stdbuf', 'setsid', 'ionice', 'taskset', 'chrt', 'flock', 'unbuffer', 'chroot', 'nsenter', 'busybox', 'caffeinate', 'arch',
]);
const FIND_RUNS = /^-(exec|execdir|ok|okdir)$/;

/**
 * One word that does not say, by itself, what it runs: quoted or expanded
 * (`"$CMD"`, `$X`), a redirection, an indirect command, or a PATH (`./x`,
 * `/opt/tool`, `scripts/t.sh`) — whose contents can change after the owner
 * approved the line.
 */
function isIndirectWord(word: string): boolean {
  if (word.startsWith('"') || word.startsWith("'") || word.includes('$') || word.includes('`') || word.startsWith('<') || word.startsWith('>')) return true;
  const name = word.startsWith('\\') ? word.slice(1) : word;
  // A quote or backslash INSIDE the word (`b''ash`, `ba\\sh`, `e''nv`): the shell removes it before
  // the lookup, so the name read here is not the program that runs. Unsure ⇒ indirect.
  if (name.includes("'") || name.includes('"') || name.includes('\\')) return true;
  return name.includes('/') || INDIRECT_COMMANDS.has(name);
}

/**
 * May a runner's (or `find -exec`'s) argument be the program it runs, and still
 * be pinned by the line? Not when it is indirect itself, a wrapper or runner
 * (`xargs env` runs `env <words read from a file>`), or a replacement
 * placeholder (`xargs -I{} {}`, `find … -exec {} \;`), which runs a program the
 * line never names.
 */
function isRunnerTargetIndirect(word: string): boolean {
  // The same allowlist as a command word: a runner's argument may BE its command word. Option words
  // (`-u`, `-n`) pass; anything an expansion can turn into another program (`ba?h`, `{}`, zsh's
  // `=bash`, `BASH`) does not. `--user=root` fails closed too.
  if (isIndirectWord(word) || !isPinnedCommandWord(word)) return true;
  const name = word.startsWith('\\') ? word.slice(1) : word;
  return WRAPPERS.has(name) || RUNNERS.has(name);
}

/**
 * `xargs -I R` / `-J R` / `-i` / `--replace`, also inside a short-option cluster
 * (`-0I R`, `-rIR`: xargs reads options with getopt): xargs substitutes input
 * into the line, so whatever word the replacement string is can be the program.
 */
const XARGS_REPLACE = /^-[^-]*[IJi]|^--replace/;

/**
 * LOWER case only: on a case-insensitive filesystem (macOS APFS by default) `BASH` runs `/bin/bash`,
 * and every name set below is matched as written, so an upper-case word would slip past them all.
 */
const PLAIN_COMMAND_CHAR = /[a-z0-9._+-]/;

/**
 * The only shape a command word may have for the line to name its program: a plain name (lower-case
 * letters, digits, `.`, `_`, `+`, `-`, after an optional leading backslash) or a builtin such as `[`. The
 * shell expands anything else before it looks the program up — quotes (`b''ash`), escapes
 * (`ba\\sh`), braces (`{bash,run.sh}`), globs (`ba?h`, `ba[s]h`, `*`) — so the word read here is
 * not what runs. An ALLOWLIST, so the next expansion nobody listed fails closed too.
 */
function isPinnedCommandWord(word: string): boolean {
  const name = word.startsWith('\\') ? word.slice(1) : word;
  if (BUILTINS.has(name) || name === '[[') return true;
  // A character walk, not a `[…]+$` regex (no trailing-anchored repetition in this module).
  return name.length > 0 && [...name].every((ch) => PLAIN_COMMAND_CHAR.test(ch));
}

const INDIRECT = 'indirect' as const;
type Indirect = typeof INDIRECT;

/**
 * Read one simple command (its command word first, wrappers already looked
 * through): `indirect` when it runs something the line does not show; the
 * program NAME it runs when that name is all it runs; `null` when it runs
 * something visible on the line that no program name pins — a runner (`xargs
 * rm`, `sudo rm x`) or `find -exec`/`-delete` — which can be remembered only by
 * its exact line.
 */
function readSimpleCommand(tokens: readonly string[]): string | null | Indirect {
  const [word, ...rest] = tokens;
  if (word === undefined) return null;
  if (isIndirectWord(word) || !isPinnedCommandWord(word)) return INDIRECT;
  const name = word.startsWith('\\') ? word.slice(1) : word;
  // A runner's target is somewhere in its arguments; any of them may be it.
  if (RUNNERS.has(name)) {
    if (name === 'xargs' && rest.some((token) => XARGS_REPLACE.test(token))) return INDIRECT;
    // `parallel` runs commands built from its INPUT (stdin, `-a file`, `:::: file`) and its options
    // take values, so no reading of the line can say what it runs: it is always indirect.
    if (name === 'parallel') return INDIRECT;
    return rest.some(isRunnerTargetIndirect) ? INDIRECT : null;
  }
  if (name === 'find') {
    let running = false;
    let commandWord = false;
    let pinned = true;
    for (const token of rest) {
      if (FIND_RUNS.test(token)) {
        running = true;
        commandWord = true;
        pinned = false;
        continue;
      }
      if (token === '-delete') pinned = false;
      // The word after `-exec` is the program: `{}` or a wrapper/runner there runs
      // what the line never names. `{}` as an ARGUMENT (`-exec rm {} \;`) is pinned.
      else if (commandWord && isRunnerTargetIndirect(token)) return INDIRECT;
      else if (running && isIndirectWord(token)) return INDIRECT;
      commandWord = false;
    }
    if (!pinned) return null;
  }
  return name;
}

/**
 * Read a `sh -c` script: `indirect` when any simple command in it is (or the
 * lexer cannot read it), otherwise every program name it runs in order, or
 * `null` when some command has no program name (or none runs at all).
 */
function readScript(script: string): string[] | null | Indirect {
  // The strict split refuses every substitution, quoted or not, and unbalanced quoting.
  const segments = splitSegments(script, true);
  if (segments === null) return INDIRECT;
  const names: string[] = [];
  let pinned = true;
  for (const segment of segments) {
    const tokens = segmentCommand(segment);
    if (tokens === UNREADABLE) return INDIRECT;
    if (tokens === null) continue; // no program runs on this segment
    const name = readSimpleCommand(tokens);
    if (name === INDIRECT) return INDIRECT;
    if (name === null) pinned = false;
    else names.push(name);
  }
  return pinned && names.length > 0 ? names : null;
}

/** A shell named by PATH or by its path in a system directory: the script it is given decides what runs. */
function isSystemShell(cmd: string): boolean {
  const index = cmd.lastIndexOf('/');
  if (!SCRIPT_SHELLS.has(basename(cmd))) return false;
  return index === -1 || SYSTEM_SHELL_DIRS.has(cmd.slice(0, index));
}

/**
 * Read a direct exec with the SAME rules as one simple command of a script:
 * a system shell's `-c` script is read as a script; anything else is
 * `[cmd, ...args]` with its wrappers looked through — so `env bash -c …`,
 * `sudo sh -c …`, `nice -n 5 ./x` and `/opt/tool` are indirect, and a wrapper
 * or runner is never itself the program.
 */
function readExec(cmd: string, args: readonly string[]): string[] | null | Indirect {
  if (isSystemShell(cmd)) {
    const script = shellScript(args);
    return script === undefined ? INDIRECT : readScript(script);
  }
  const tokens = stripWrappers([cmd, ...args], false);
  if (tokens === UNREADABLE) return INDIRECT;
  if (tokens === null) return null;
  const name = readSimpleCommand(tokens);
  return name === INDIRECT ? INDIRECT : name === null ? null : [name];
}

/**
 * Is this exec INDIRECT — does what it runs depend on something other than
 * the line itself (LEN-25)? `eval`, `source` or `.`; command or process
 * substitution, quoted or not; a program run by a path rather than a name; a
 * nested shell; a command word nobody can read off the line. Such a line is
 * never remembered, even by its exact text: approving
 * `sh -c 'eval "$(cat cmd.txt)"'` once must not let the agent rewrite
 * `cmd.txt` and run anything under that approval. Anything the lexer cannot
 * read (unbalanced quotes, `${…}`) counts as indirect — unsure means ask.
 */
export function isIndirectCommand(cmd: string, args: readonly string[]): boolean {
  return readExec(cmd, args) === INDIRECT;
}

/**
 * The subjects a request is keyed on, or `null` when it has none it could be
 * durably approved under (the request is then asked about every time): a
 * terminal, which is never remembered; an INDIRECT command (LEN-25,
 * `isIndirectCommand`); or a command whose programs cannot be pinned on a
 * machine with no command hash.
 */
export function approvalSubjects(request: NormalizedRequest, deps: ApprovalMatchDeps): readonly string[] | null {
  switch (request.op) {
    case 'exec': {
      const cmd = request.cmd;
      if (cmd === undefined || cmd.length === 0) return null;
      // Indirection first (LEN-25): what runs is not on the line, so nothing — not
      // a program, not the exact line — may remember it.
      // An environment that redirects what a program name runs makes it indirect too.
      if (Object.keys(request.env).some(redirectsProgram)) return null;
      const reading = readExec(cmd, request.args ?? []);
      if (reading === INDIRECT) return null;
      const programs = reading === null ? null : programSubjects(reading, deps);
      if (programs !== null) return programs;
      // No program to key on (LEN-4): the request is keyed on its exact line, folder and environment.
      if (deps.hashCommand === undefined) return null;
      return [exactCommandSubject(request, deps.hashCommand)];
    }
    case 'fs_write': {
      // A SENSITIVE write is keyed on the FILE, not the root (hardening A3):
      // approving one git hook must never cover every future write under the
      // same root. When any file in the request is sensitive, EVERY path in it
      // becomes its own subject, so what the approval covers is exactly the
      // set of files the owner was shown.
      if (sensitiveWrites(request.paths, request.writeModes, deps.statMode, deps.homedir).length > 0) {
        const subjects: string[] = [];
        for (const path of request.paths) {
          const subject = `file:${path}`;
          if (!subjects.includes(subject)) subjects.push(subject);
        }
        return subjects.length === 0 ? null : subjects;
      }
      return rootSubjects(request.paths, deps);
    }
    case 'fs_read':
      return rootSubjects(request.paths, deps);
    case 'pty_open':
      return null;
    default:
      return null;
  }
}

/** The program subjects of the names an exec runs, or `null` when any cannot be resolved. */
function programSubjects(names: readonly string[], deps: ApprovalMatchDeps): readonly string[] | null {
  const subjects: string[] = [];
  for (const name of names) {
    const subject = programSubject(name, deps);
    if (subject === null) return null;
    if (!subjects.includes(subject)) subjects.push(subject);
  }
  return subjects;
}

/** The policy root every path resolves inside — the subject of an ordinary file operation. */
function rootSubjects(paths: readonly string[], deps: ApprovalMatchDeps): readonly string[] | null {
  const subjects: string[] = [];
  for (const path of paths) {
    const root = deps.roots.find((candidate) => isInsideRoot(path, candidate));
    if (root === undefined) return null;
    const subject = `root:${root}`;
    if (!subjects.includes(subject)) subjects.push(subject);
  }
  return subjects.length === 0 ? null : subjects;
}

// ---- matching ---------------------------------------------------------------

/** What a remembered approval of this request would cover — the one sentence the card and the terminal prompt say about it. */
export type ApprovalCoverage = 'program' | 'command' | 'folder' | 'file' | 'never';

export function approvalCoverage(subjects: readonly string[] | null): ApprovalCoverage {
  if (subjects === null) return 'never';
  if (subjects.some((subject) => subject.startsWith('exact:'))) return 'command';
  if (subjects.some((subject) => subject.startsWith('file:'))) return 'file';
  if (subjects.some((subject) => subject.startsWith('root:'))) return 'folder';
  return 'program';
}

export interface ApprovalCoverageMatch {
  readonly match: ApprovalMatch;
  /** The subjects the request is keyed on (`null` = unresolvable). */
  readonly subjects: readonly string[] | null;
  /** On `covered`: the approval ids that cover it, for the audit line. */
  readonly approvalIds: readonly string[];
}

/**
 * The full answer; `matchApproval` is its verdict word. An approval bound to
 * one conversation (`chat` scope) covers a request only from that same
 * conversation; every other approval covers the owner's requests from any
 * chat, as before.
 */
export function findApprovalCoverage(approvals: readonly DurableApproval[], grant: Grant, request: NormalizedRequest, now: number, deps: ApprovalMatchDeps): ApprovalCoverageMatch {
  const subjects = approvalSubjects(request, deps);
  if (subjects === null || grant.op !== request.op) return { match: 'ask', subjects, approvalIds: [] };
  const ids: string[] = [];
  let expired = false;
  for (const subject of subjects) {
    const candidates = approvals.filter(
      (a) =>
        a.envId === grant.envId &&
        a.userId === grant.principal.userId &&
        a.op === grant.op &&
        a.subject === subject &&
        (a.conversationId === undefined || a.conversationId === grant.principal.conversationId),
    );
    if (candidates.length === 0) return { match: 'ask', subjects, approvalIds: [] };
    const live = candidates.find((a) => a.expiresAt === null || a.expiresAt > now);
    if (live === undefined) {
      expired = true;
      continue;
    }
    if (!ids.includes(live.approvalId)) ids.push(live.approvalId);
  }
  return expired ? { match: 'expired', subjects, approvalIds: [] } : { match: 'covered', subjects, approvalIds: ids };
}

/**
 * Is this normalised request covered by an unexpired approval for every
 * subject it names? `expired` means every subject has an approval but at
 * least one has only expired ones; `ask` means at least one has none (or the
 * request has no subjects at all).
 */
export function matchApproval(approvals: readonly DurableApproval[], grant: Grant, request: NormalizedRequest, now: number, deps: ApprovalMatchDeps): ApprovalMatch {
  return findApprovalCoverage(approvals, grant, request, now, deps).match;
}

// ---- the file ---------------------------------------------------------------

export const APPROVALS_FILE_VERSION = 1;

const approvalRowSchema = z
  .object({
    approvalId: z.string().min(1),
    envId: z.string().min(1),
    userId: z.string().min(1),
    op: z.enum(GRANT_OPS),
    subject: z.string().regex(/^(exec|builtin|exact|root|file):.+$/),
    scope: z.enum(DURABLE_APPROVAL_SCOPES),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .refine((row) => (row.scope === '30d' ? row.expiresAt !== null : row.expiresAt === null), 'expiry must match the scope');

export const approvalsFileSchema = z
  .object({
    version: z.literal(APPROVALS_FILE_VERSION),
    approvals: z.array(approvalRowSchema),
  })
  .strict();

/**
 * Parse the approvals file's contents. `null` for ANY defect — an unknown
 * field, a scope that must never be persisted, an expiry that contradicts its
 * scope, one bad row among good ones — so a damaged file can only ever make
 * the machine ask MORE, never less. Never a partial list. The file version is
 * unchanged: `chat` and `session` rows never reach it, and an `exact:` subject
 * is a string like any other.
 */
export function parseApprovalsFile(input: unknown): DurableApproval[] | null {
  const parsed = approvalsFileSchema.safeParse(input);
  return parsed.success ? parsed.data.approvals : null;
}
