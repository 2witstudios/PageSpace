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
 * ask.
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
const BUILTINS = new Set(['cd', 'echo', 'export', 'pwd', 'true', 'false', 'test', '[', 'set', 'unset', 'printf', 'read', 'exit', 'return', 'shift', 'wait', 'type', 'alias', 'umask', 'ulimit', 'trap', 'hash', 'times', 'getopts', 'let', 'local', 'readonly', ':']);
/** Words after which the next word is the command: a wrapper we look through. */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin']);
/** Words that run something we cannot see: never a subject. */
const OPAQUE = new Set(['eval', 'exec', 'source', '.', 'xargs', 'sudo', 'doas', 'su', 'watch', 'case', ...SCRIPT_SHELLS]);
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

/**
 * The words of one simple command from its command word on — after the
 * control keywords, env assignments and wrappers that precede it — or `null`
 * when the segment runs no program (pure syntax, `for x in …`, assignments
 * only). Shared by `shellCommandWords` and `isIndirectCommand`, so what an
 * approval is keyed on and what it refuses to remember read the same word.
 */
function segmentCommand(segment: string): string[] | null {
  let tokens = words(segment.trim());
  // Grouping and control keywords that precede the command on this segment.
  while (tokens.length > 0) {
    const head = tokens[0] as string;
    if (PRECEDING_KEYWORDS.has(head)) {
      tokens = tokens.slice(1);
      continue;
    }
    // `(cmd` / `{cmd` / `!cmd` without a space.
    if ((head.startsWith('(') || head.startsWith('{') || head.startsWith('!')) && head.length > 1) {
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
  let index = 0;
  for (;;) {
    const token = tokens[index];
    if (token === undefined) break;
    if (ENV_ASSIGNMENT.test(token)) {
      index += 1;
      continue;
    }
    if (WRAPPERS.has(token)) {
      index += 1;
      // Skip the wrapper's own options (`timeout 5`, `nice -n 5` are approximated: any leading `-option` word).
      while (tokens[index] !== undefined && (tokens[index] as string).startsWith('-')) index += 1;
      if (token === 'timeout' && tokens[index] !== undefined && /^\d/.test(tokens[index] as string)) index += 1;
      continue;
    }
    break;
  }
  const command = tokens.slice(index);
  return command.length === 0 ? null : command;
}

/**
 * The command word of every simple command in a shell script, in order —
 * or `null` when any part of it cannot be attributed to a program name.
 * Conservative on purpose: this decides what a durable approval COVERS, so
 * "I am not sure" must mean "ask", never "assume".
 */
export function shellCommandWords(script: string): string[] | null {
  const segments = splitSegments(script);
  if (segments === null) return null;
  const out: string[] = [];
  for (const segment of segments) {
    const tokens = segmentCommand(segment);
    const word = tokens?.[0];
    if (tokens === null || word === undefined) continue; // no program runs on this segment
    if (word.startsWith('"') || word.startsWith("'") || word.includes('$') || word.includes('`')) return null;
    const name = word.startsWith('\\') ? word.slice(1) : word;
    if (OPAQUE.has(name) || OPAQUE.has(basename(name))) return null;
    if (name === 'find' && tokens.slice(1).some((t) => /^-(exec|execdir|ok|okdir|delete)$/.test(t))) return null;
    out.push(name);
  }
  return out.length === 0 ? null : out;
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
 */
const INDIRECT_COMMANDS = new Set(['eval', 'source', '.', 'su', 'watch', 'case', ...SCRIPT_SHELLS]);
/** Programs that run another program named somewhere in their arguments. */
const RUNNERS = new Set(['xargs', 'sudo', 'doas', 'exec']);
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
  return name.includes('/') || INDIRECT_COMMANDS.has(name);
}

/** One simple command (its command word first) runs something the line does not show. */
function isIndirectSimpleCommand(tokens: readonly string[]): boolean {
  const [word, ...rest] = tokens;
  if (word === undefined) return false;
  if (isIndirectWord(word)) return true;
  const name = word.startsWith('\\') ? word.slice(1) : word;
  // A runner's target is somewhere in its arguments; any of them may be it.
  if (RUNNERS.has(name)) return rest.some(isIndirectWord);
  if (name === 'find') {
    let running = false;
    for (const token of rest) {
      if (FIND_RUNS.test(token)) running = true;
      else if (running && isIndirectWord(token)) return true;
    }
  }
  return false;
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
  if (cmd.includes('/')) return true;
  if (!SCRIPT_SHELLS.has(cmd)) return isIndirectSimpleCommand([cmd, ...args]);
  const script = shellScript(args);
  if (script === undefined) return true;
  // The strict split refuses every substitution, quoted or not, and unbalanced quoting.
  const segments = splitSegments(script, true);
  if (segments === null) return true;
  return segments.some((segment) => {
    const tokens = segmentCommand(segment);
    return tokens !== null && isIndirectSimpleCommand(tokens);
  });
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
      const args = request.args ?? [];
      const programs = programsOfScript(cmd, args, deps);
      if (programs !== null) return programs;
      // No program to key on (LEN-4): the request is keyed on its exact line,
      // folder and environment — unless what it runs is not on the line at all (LEN-25).
      if (deps.hashCommand === undefined || isIndirectCommand(cmd, args)) return null;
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

/** The program subjects of an exec — every program a `sh -c` script names, or the one program it runs — or `null` when any cannot be attributed. */
function programsOfScript(cmd: string, args: readonly string[], deps: ApprovalMatchDeps): readonly string[] | null {
  if (!SCRIPT_SHELLS.has(basename(cmd))) {
    const subject = programSubject(cmd, deps);
    return subject === null ? null : [subject];
  }
  // Only the `-c <script>` form is understood; any other way of driving a shell is opaque.
  const script = shellScript(args);
  if (script === undefined) return null;
  const names = shellCommandWords(script);
  if (names === null) return null;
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
