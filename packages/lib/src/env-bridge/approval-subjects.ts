/**
 * What a remembered approval is keyed on — the SUBJECTS of a request (GA wave
 * 2, leaf 2; LEN-39 split this out of `decide-approval.ts`).
 *
 * WHAT AN APPROVAL IS FOR. An approval is keyed on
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
 * the program is not `sh` — it is every program the script names. The shared
 * shell reader (`shell-reader.ts`, read under the `subjects` policy) splits the
 * script into simple commands; this drops env assignments, wrappers and
 * control keywords, and keys on EACH command word. A script is covered only
 * when EVERY word is.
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
 * approval. Anything the reader cannot read counts as indirect: unsure means
 * ask. Indirection is decided FIRST, with one reader for both paths: a
 * direct exec is read as one simple command of a script (`readExec`), its
 * wrappers (`env`, `nice -n 5`, `timeout -s KILL 5`, …) looked through with
 * their option values consumed — an option the table cannot read is
 * indirect — so `env bash -c …` and `/opt/tool` are never remembered, and a
 * wrapper or runner (`sudo`, `xargs`) is never itself the program. Only a
 * shell named by PATH or living in `/bin` or `/usr/bin` has its `-c` script
 * read; a shell anywhere else is a program run by a path.
 *
 * Pure: the program resolver and the command hash are injected; there is no
 * I/O here.
 */
import { canonicalizeArgs, type HashBytes } from './grant';
import type { NormalizedRequest } from './execution-request';
import { sensitiveWrites } from './classify-write';
import { trimTrailing } from './path-text';
import {
  ENV_ASSIGNMENT,
  NESTED_SHELLS,
  SCRIPT_SHELLS,
  UNREADABLE,
  isRunner,
  isWrapperOrRunner,
  looksThrough,
  redirectsProgram,
  shellScriptArgument,
  skipWrapperOptions,
  SHELL_STRING_RUNNERS,
  splitCommands,
  stripKeywords,
  type Unreadable,
} from './shell-reader';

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

/** `read` options that take a value which is not a variable name (`-p '[y/n] '`, `-d ';'`). */
const READ_VALUE_OPTIONS = new Set(['d', 'i', 'n', 'N', 'p', 't', 'u']);

/**
 * The operands of a name-taking builtin that are variable NAMES: for `printf` only the `-v` one (the
 * format `'[%s]'` is text), for `read` its operands and `-a` value but not `-p`/`-d`/… values, and
 * every operand of the others.
 */
function variableNames(name: string, rest: readonly string[]): readonly string[] {
  if (name === 'printf') {
    const names: string[] = [];
    for (let at = 0; at < rest.length; at += 1) {
      const token = rest[at] as string;
      if (token === '--' || !token.startsWith('-')) break;
      if (token === '-v') names.push(rest[at + 1] ?? '');
      else if (token.startsWith('-v')) names.push(token.slice(2));
    }
    return names;
  }
  if (name !== 'read') return rest;
  const names: string[] = [];
  let options = true;
  for (let at = 0; at < rest.length; at += 1) {
    const token = rest[at] as string;
    if (!options || !token.startsWith('-') || token.length === 1) {
      names.push(token);
      continue;
    }
    if (token === '--') {
      options = false;
      continue;
    }
    for (let j = 1; j < token.length; j += 1) {
      const letter = token[j] as string;
      if (letter !== 'a' && !READ_VALUE_OPTIONS.has(letter)) continue;
      const value = j + 1 < token.length ? token.slice(j + 1) : (rest[(at += 1)] ?? '');
      if (letter === 'a') names.push(value);
      break;
    }
  }
  return names;
}

/** Builtins that take variable names as operands (`read NAME`, `printf -v NAME`, `unset NAME`, …). */
const NAME_BUILTINS = new Set(['export', 'unset', 'printf', 'read', 'wait', 'getopts', 'local', 'readonly']);
const BUILTINS = new Set(['cd', 'echo', 'export', 'pwd', 'true', 'false', 'test', '[', 'set', 'unset', 'printf', 'read', 'exit', 'return', 'shift', 'wait', 'type', 'umask', 'ulimit', 'times', 'getopts', 'local', 'readonly', ':']);
/**
 * The directories a shell named by PATH is trusted from (`/bin/sh -c …` reads
 * like `sh -c …`). A shell anywhere else is a program run by a path: the file
 * can be anything, so the line is indirect.
 */
const SYSTEM_SHELL_DIRS = new Set(['/bin', '/usr/bin']);

// ---- reading a command line -------------------------------------------------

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
    if (looksThrough(wrapper, 'subjects')) {
      const next = skipWrapperOptions(wrapper, tokens, index + 1, 'subjects');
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
 * The command word of every simple command in a shell script, in order —
 * or `null` when any part of it cannot be attributed to a program name.
 * Conservative on purpose: this decides what a durable approval COVERS, so
 * "I am not sure" must mean "ask", never "assume".
 */
export function shellCommandWords(script: string): string[] | null {
  const reading = readScript(script);
  return reading === INDIRECT ? null : reading;
}

// ---- indirection (LEN-25) ---------------------------------------------------

/**
 * Command words that run text the line does not contain — `eval`, `source`
 * and `.` read it from a string or a file; a nested shell, `su` and `watch`
 * hand a string to a shell; `case` hides its branches from the reader;
 * `trap` runs its string later, `alias` makes a later word run something else
 * (`sh` expands aliases), `hash -p /bin/rm ls` makes a later `ls` run `rm`, and
 * `let` evaluates arithmetic, whose array subscripts run substitutions.
 *
 * Every shell in `NESTED_SHELLS` is here (LEN-38): `fish`, PowerShell, cmd.exe
 * and the shells the seatbelt cannot read, as well as `SCRIPT_SHELLS`. Only a system POSIX shell's `-c`
 * script is read for its programs (`isSystemShell`); any other shell would be
 * keyed as an ordinary program, so one remembered `fish -c 'ls'` would cover
 * every later `fish -c '<anything>'`. Because a runner's every argument is
 * checked against this set (`isRunnerTargetIndirect`), a runner line that merely
 * mentions a shell's name (`xargs grep -l cmd`) is indirect too: fail closed.
 */
const INDIRECT_COMMANDS = new Set(['eval', 'source', '.', 'watch', 'case', 'trap', 'alias', 'hash', 'let', 'declare', 'typeset', '[[', ...SHELL_STRING_RUNNERS, ...NESTED_SHELLS]);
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
  return isWrapperOrRunner(name);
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
  // A builtin that sets, reads or unsets a variable steering program lookup (`export PATH=/x`,
  // `read PATH`, `local LD_PRELOAD=…`) changes what every later name on the line runs. Only the
  // operands that name a variable count: `echo PATH=/tmp` prints text.
  if (NAME_BUILTINS.has(name) && variableNames(name, rest).some((token) => redirectsProgram(token.split('=')[0] as string))) return INDIRECT;
  // A builtin that takes a variable NAME evaluates an array subscript in it as arithmetic, which
  // runs a substitution held directly or in a variable (`read 'b[x]'` with `x='a[$(rm x)]'`). An
  // integer local (`local -i y=x`) evaluates every value assigned to it the same way.
  if (NAME_BUILTINS.has(name) && variableNames(name, rest).some((token) => token.includes('['))) return INDIRECT;
  if (name === 'local' && rest.some((token) => /^-[a-zA-Z]*i/.test(token))) return INDIRECT;
  // A runner's target is somewhere in its arguments; any of them may be it.
  if (isRunner(name)) {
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
 * reader cannot read it), otherwise every program name it runs in order, or
 * `null` when some command has no program name (or none runs at all).
 */
function readScript(script: string): string[] | null | Indirect {
  // The `subjects` policy refuses every substitution, quoted or not, and anything unreadable.
  const commands = splitCommands(script, 'subjects');
  if (commands === null) return INDIRECT;
  const names: string[] = [];
  let pinned = true;
  for (const words of commands) {
    const command = stripKeywords(words, 'subjects');
    if (command === null) continue; // no program runs in this command
    const tokens = stripWrappers(command, true);
    if (tokens === UNREADABLE) return INDIRECT;
    if (tokens === null) continue;
    const name = readSimpleCommand(tokens);
    if (name === INDIRECT) return INDIRECT;
    if (name === null) pinned = false;
    else names.push(name);
  }
  return pinned && names.length > 0 ? names : null;
}

/**
 * A shell named by PATH or by its path in a system directory: the script it is
 * given decides what runs. POSIX paths only: `C:\bin\sh` is a program run by a
 * path, never a system shell.
 */
function isSystemShell(cmd: string): boolean {
  const index = cmd.lastIndexOf('/');
  if (!SCRIPT_SHELLS.has(cmd.slice(index + 1))) return false;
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
    const script = shellScriptArgument(args, 'subjects');
    return script === null ? INDIRECT : readScript(script);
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
 * `cmd.txt` and run anything under that approval. Anything the reader cannot
 * read (unbalanced quotes, `${…}`) counts as indirect — unsure means ask.
 */
export function isIndirectCommand(cmd: string, args: readonly string[]): boolean {
  return readExec(cmd, args) === INDIRECT;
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
