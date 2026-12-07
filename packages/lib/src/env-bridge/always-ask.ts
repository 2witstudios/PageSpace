/**
 * The always-ask list (LEN-9) — a small, closed SEATBELT that applies at
 * every access level, Full access included.
 *
 * Full access means "without asking". Two things still ask, because they are
 * the accidents nobody means to approve:
 *
 *   - a command this module RECOGNIZES as deleting the owner's home folder or
 *     the top of the disk (`rm -rf ~`, `rm -rf "$HOME"/*`, `sudo rm -rf /`,
 *     the same behind `sudo`/`env`/`nice`/… or inside an `sh -c` script —
 *     nested scripts included — and the Windows equivalents), or a nested
 *     shell script it could not read through (fail closed);
 *   - a file write directly inside a credential folder of the home directory
 *     (`classify-write.ts`, reason `credential_folder`).
 *
 * WHAT THIS IS NOT. A recognizer, not a boundary. It sees the command line as
 * written; a path built at run time (`rm -rf "$(cat x)"`), a script file, or a
 * program nobody listed is invisible to it, and a control such as deleting a
 * build folder inside the project must NOT trigger it. It catches the common
 * accident and puts the owner in front of it; only OS confinement would be a
 * boundary, and the documents say so.
 *
 * An always-ask command is asked about ONCE each time: it carries no durable
 * subject, so no approval of `rm` — however remembered — ever covers it.
 *
 * Pure and total: the command line comes off the wire, the home directory is
 * injected, and nothing here performs I/O, reads a clock or throws.
 */
import { SCRIPT_SHELLS, trimTrailing } from './decide-approval';

export const ALWAYS_ASK_COMMAND_REASONS = ['delete_home', 'delete_root', 'unreadable_script'] as const;
export type AlwaysAskCommandReason = (typeof ALWAYS_ASK_COMMAND_REASONS)[number];

export interface AlwaysAskCommandInput {
  /** The normalized request's command — `cmd` exactly as requested. */
  readonly cmd: string;
  /** The normalized request's arguments, in order. */
  readonly args?: readonly string[];
  /** The normalized request's working directory. */
  readonly cwd: string;
}

export interface AlwaysAskDeps {
  /** The owner's home directory, in the same form as `cwd` and the command's paths; `null` = unknown, and then only the top of the disk is decided. */
  readonly homedir: string | null;
}

/** The reason as a plain clause the owner can act on — the same words on the terminal prompt and the chat card. */
export function describeAlwaysAskCommand(reason: AlwaysAskCommandReason): string {
  switch (reason) {
    case 'delete_home':
      return 'looks like it deletes your home folder';
    case 'delete_root':
      return 'looks like it deletes the top of the disk';
    case 'unreadable_script':
      return 'runs a shell script PageSpace could not read through, so it could not be checked for deleting your home folder or the top of the disk';
  }
}

const POSIX_DELETERS = new Set(['rm']);
/** Words after which the next word is the command. */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin', 'exec']);
/** The short options of each wrapper that take the NEXT word as their value (`sudo -u root`, `env -u X`, `nice -n 5`). */
const WRAPPER_VALUE_OPTIONS: Readonly<Record<string, string>> = { sudo: 'CDgpRrTtUu', doas: 'Cu', env: 'CSu', nice: 'n', timeout: 'ks', exec: 'a', time: 'fo' };
/** The long options, of any wrapper, that take the next word as their value when not written `--name=value`. */
const WRAPPER_LONG_VALUE_OPTIONS = new Set(['--user', '--group', '--prompt', '--close-from', '--chdir', '--host', '--role', '--type', '--other-user', '--command-timeout', '--chroot', '--unset', '--split-string', '--adjustment', '--signal', '--kill-after', '--format', '--output']);
/** How many `sh -c` scripts deep the seatbelt reads; a script nested deeper asks (fail closed). */
const MAX_SCRIPT_DEPTH = 4;
/** Control keywords that precede a command on the same line of a script. */
const LEADING_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '(', 'fi', 'done', ';']);
/** The shells whose `-c` script the seatbelt reads: the ones a program subject is derived from, and `fish`. */
const SEATBELT_SHELLS = new Set([...SCRIPT_SHELLS, 'fish']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const POWERSHELL = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const POWERSHELL_DELETERS = new Set(['remove-item', 'rm', 'ri', 'rmdir', 'del', 'erase']);
const CMD = new Set(['cmd', 'cmd.exe']);
const CMD_DELETERS = new Set(['rd', 'rmdir', 'del', 'erase']);
/** `$HOME` / `${HOME}` at the start of a path, as a whole word or before a `/`. */
const HOME_VARIABLE = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/;

/** The last component of a path, POSIX or Windows (`C:\Windows\System32\cmd.exe` is `cmd.exe`). */
function basename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index === -1 ? path : path.slice(index + 1);
}

/** Strip one matching pair of surrounding quotes, the way the shell would. */
function unquote(word: string): string {
  if (word.length >= 2) {
    const first = word[0] as string;
    if ((first === '"' || first === "'") && word[word.length - 1] === first) return word.slice(1, -1);
  }
  return word;
}

/**
 * A word of a shell script as the shell hands it to the program: every quote removed wherever it
 * sits (`"$HOME"/*` is `$HOME/*`) and backslash escapes taken (`\"` inside double quotes is `"`), so
 * a nested `-c` script arrives as the script it is.
 */
function dequote(word: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < word.length) {
      const next = word[i + 1] as string;
      // Inside double quotes a backslash only escapes `$`, `` ` ``, `"`, `\` and a newline.
      if (quote === null || '$`"\\\n'.includes(next)) {
        out += next;
        i += 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * The simple commands of a script as words, quotes and backslashes kept on each word (`dequote`
 * takes them off), or `null` when a quote never closes. Commands split on `;`, `|`, `&` and newlines
 * outside quotes; words on blanks outside quotes. A backslash outside single quotes escapes the
 * next character, so the `'\''` idiom a nested script is quoted with stays one word. Substitutions
 * are kept as ordinary word characters: this must not MISS a command because of one elsewhere.
 */
function scriptCommands(script: string): string[][] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const endWord = (): void => {
    if (current.length > 0) words.push(current);
    current = '';
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] as string;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      current += ch + (script[i + 1] as string);
      i += 1;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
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
      endWord();
      if (words.length > 0) commands.push(words);
      words = [];
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord();
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  endWord();
  if (words.length > 0) commands.push(words);
  return commands;
}

/** Strip the grouping closers a subshell or brace group leaves on its last word — `(rm -rf ~)` — but never a balanced `${…}`. */
function ungroup(word: string): string {
  let out = word;
  for (const [open, close] of [['(', ')'], ['{', '}']] as const) {
    let balance = 0;
    for (const ch of out) balance += ch === open ? 1 : ch === close ? -1 : 0;
    while (balance < 0 && out.endsWith(close)) {
      out = out.slice(0, -1);
      balance += 1;
    }
  }
  return out;
}

/**
 * A target as the path it actually names: `~`, `$HOME` and `${HOME}` expanded, `.` and `..`
 * resolved against the folder the command runs in, repeated slashes collapsed. `//`, `~/.`,
 * `$HOME/.` and `..` from a folder inside home are then what they delete.
 */
function resolveTarget(target: string, cwd: string, home: string): string {
  let path = target;
  if (path === '~') path = home;
  else if (path.startsWith('~/')) path = `${home}/${path.slice(2)}`;
  else path = path.replace(HOME_VARIABLE, () => home);
  if (!path.startsWith('/')) path = `${cwd === '/' ? '' : cwd}/${path}`;
  const kept: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      kept.pop();
      continue;
    }
    kept.push(part);
  }
  return `/${kept.join('/')}`;
}

function homeOf(deps: AlwaysAskDeps): string | null {
  return deps.homedir === null || deps.homedir.length === 0 ? null : trimTrailing(deps.homedir, '/');
}

/**
 * Whether a target is the top of the disk or the home folder. Unknown home ⇒ only the disk is decided.
 */
function targetReason(target: string, cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  if (target === '/' || target === '/*') return 'delete_root';
  const home = homeOf(deps)?.toLowerCase() ?? null;
  if (home === null) return null;
  const spelled = trimTrailing(target, '/').toLowerCase();
  if (spelled === '~' || spelled === '~/*' || spelled === '$home' || spelled === '${home}') return 'delete_home';
  const resolved = resolveTarget(target, cwd, home).toLowerCase();
  if (resolved === '/' || resolved === '/*') return 'delete_root';
  if (resolved === home || resolved === `${home}/*`) return 'delete_home';
  return null;
}

/** The command word with any leading `(`, `{` or `!` taken off (`( rm …`, `! rm …`). */
function commandWord(word: string): string {
  return basename(word.replace(/^[({!]+/, '')).toLowerCase();
}

function skipAssignments(words: readonly string[], from: number): number {
  let index = from;
  while (words[index] !== undefined && ENV_ASSIGNMENT.test(words[index] as string)) index += 1;
  return index;
}

/** The index of the first word after a wrapper's own options (`sudo -u root -E <here>`, `timeout -s KILL 5s <here>`). */
function skipWrapperOptions(wrapper: string, words: readonly string[], from: number): number {
  const valued = WRAPPER_VALUE_OPTIONS[wrapper] ?? '';
  let index = from;
  for (;;) {
    const word = words[index];
    if (word === undefined) return index;
    if (word === '--') return index + 1;
    if (word.startsWith('--')) {
      index += !word.includes('=') && WRAPPER_LONG_VALUE_OPTIONS.has(word) ? 2 : 1;
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      // In a cluster (`-Eu root`, `-uroot`), the first option that takes a value takes the rest of the word, or the next word when it ends the cluster.
      const cluster = word.slice(1);
      const at = [...cluster].findIndex((ch) => valued.includes(ch));
      index += at !== -1 && at === cluster.length - 1 ? 2 : 1;
      continue;
    }
    break;
  }
  // `timeout [options] DURATION command`.
  if (wrapper === 'timeout' && words[index] !== undefined && /^\d/.test(words[index] as string)) index += 1;
  return index;
}

/**
 * The always-ask reason for one command line (`words`, already as the program receives them), or
 * `null`. Wrappers (`sudo -u root`, `env -i X=1`, `nice -n 5`, `nohup`, `exec`, …) are looked
 * through to the command they run; a shell's `-c` script is read, to a bounded depth; PowerShell and
 * cmd.exe are read in their own shapes; anything else is decided as a POSIX deleter.
 */
function commandReason(words: readonly string[], cwd: string, deps: AlwaysAskDeps, depth: number): AlwaysAskCommandReason | null {
  const start = skipAssignments(words, 0);
  let index = start;
  let wrapped = false;
  for (;;) {
    const word = words[index];
    if (word === undefined) break;
    const name = commandWord(word);
    if (!WRAPPERS.has(name)) break;
    wrapped = true;
    index = skipAssignments(words, skipWrapperOptions(name, words, index + 1));
  }
  const program = words[index];
  if (program === undefined) return null;
  const name = commandWord(program);
  const rest = words.slice(index + 1);
  if (SEATBELT_SHELLS.has(name)) {
    const script = scriptArgument(rest);
    if (script !== null) return scriptReason(script, cwd, deps, depth + 1);
  }
  if (POWERSHELL.has(name)) {
    const at = rest.findIndex((arg) => ['-c', '-command', '-commandwithargs'].includes(arg.toLowerCase()));
    const script = at === -1 ? undefined : rest[at + 1];
    return script === undefined || script.startsWith('-') ? null : powerShellReason(script, deps);
  }
  if (CMD.has(name)) {
    const at = rest.findIndex((arg) => arg.toLowerCase() === '/c' || arg.toLowerCase() === '/k');
    return at === -1 ? null : cmdReason(rest.slice(at + 1).join(' '), deps);
  }
  // A wrapper option this does not know may have hidden the shell one word further: the first
  // shell after the wrapper that is handed a `-c` script is read too.
  if (wrapped) {
    for (let at = start + 1; at < words.length; at += 1) {
      if (!SEATBELT_SHELLS.has(commandWord(words[at] as string))) continue;
      const script = scriptArgument(words.slice(at + 1));
      if (script === null) continue;
      const reason = scriptReason(script, cwd, deps, depth + 1);
      if (reason !== null) return reason;
    }
  }
  return posixArgvReason(words, wrapped ? start : index, index, wrapped, cwd, deps);
}

/**
 * The always-ask reason for one POSIX deleter line, or `null`. A deleter must carry a RECURSIVE
 * flag and name a dangerous target: `rm -f /etc/hosts` is not an accident this list exists for, and
 * `rm -rf build` is ordinary work.
 */
function posixArgvReason(words: readonly string[], start: number, commandAt: number, wrapped: boolean, cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  // WHERE THE DELETER IS. Behind a wrapper (`sudo`, `env`, `timeout`, …) it is the command the
  // wrapper runs — or, should a wrapper option this does not know have shifted it, the first deleter
  // word after the wrapper. Any other command must BE the deleter: `echo rm -rf ~` deletes nothing.
  const locate = (isOne: (word: string) => boolean): number => {
    const at = words[commandAt];
    if (at !== undefined && isOne(at)) return commandAt;
    if (!wrapped) return -1;
    return words.findIndex((word, index) => index > start && !ENV_ASSIGNMENT.test(word) && isOne(word));
  };
  const deleterAt = locate((word) => POSIX_DELETERS.has(commandWord(word)));
  if (deleterAt === -1) {
    // Two other ways a sentence empties a folder. `find <folder> -delete` deletes the folder's
    // whole tree, and `rsync --delete <empty folder> <folder>` empties the destination.
    const findAt = locate((word) => commandWord(word) === 'find');
    if (findAt !== -1 && words.slice(findAt + 1).includes('-delete')) {
      for (const word of words.slice(findAt + 1)) {
        if (word !== '-delete' && !word.startsWith('-')) {
          const reason = targetReason(ungroup(word), cwd, deps);
          if (reason !== null) return reason;
        }
      }
      return null;
    }
    const rsyncAt = locate((word) => commandWord(word) === 'rsync');
    if (rsyncAt !== -1 && words.slice(rsyncAt + 1).some((word) => /^--delete(-all|-before|-during|-delay|-excluded)?$/.test(word))) {
      const paths = words.slice(rsyncAt + 1).filter((word) => !word.startsWith('-'));
      const destination = paths[paths.length - 1];
      return destination === undefined ? null : targetReason(ungroup(destination), cwd, deps);
    }
    return null;
  }
  let recursive = false;
  let dangerous: AlwaysAskCommandReason | null = null;
  let optionsEnded = false;
  for (const word of words.slice(deleterAt + 1)) {
    if (!optionsEnded && word === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith('-')) {
      if (word.startsWith('--') ? word === '--recursive' : /[rR]/.test(word.slice(1))) recursive = true;
      continue;
    }
    dangerous ??= targetReason(ungroup(word), cwd, deps);
  }
  return recursive ? dangerous : null;
}

/**
 * The simple commands of a shell script, each with the folder it runs in. A script nested deeper
 * than `MAX_SCRIPT_DEPTH`, or one whose quotes do not close, cannot be read — and asks.
 */
function scriptReason(script: string, cwd: string, deps: AlwaysAskDeps, depth: number): AlwaysAskCommandReason | null {
  const commands = depth > MAX_SCRIPT_DEPTH ? null : scriptCommands(script);
  if (commands === null) return 'unreadable_script';
  // `cd ~ && rm -rf .` deletes home: a later command acts in whatever folder an earlier `cd` left.
  const home = homeOf(deps);
  let dir = cwd;
  for (let tokens of commands) {
    while (tokens.length > 0 && LEADING_KEYWORDS.has(tokens[0] as string)) tokens = tokens.slice(1);
    const words = tokens.map((raw) => dequote(raw));
    if (words[0] === 'cd' && home !== null) {
      // `cd` alone goes home; an option word (`-L`, `-P`) is stepped over; `cd -` goes back to a folder this cannot know, so the folder is left as it is.
      const destination = words.slice(1).find((word) => !word.startsWith('-'));
      if (destination !== undefined) dir = resolveTarget(ungroup(destination), dir, home);
      else if (words[1] === undefined) dir = home;
      continue;
    }
    const reason = commandReason(words, dir, deps, depth);
    if (reason !== null) return reason;
  }
  return null;
}

/**
 * The script a shell is asked to run, wherever its options put it: after the first short option
 * that contains `c` (`-c`, `-lc`, `-xc`, `-o pipefail -c`), and only when one does. A shell run
 * without `-c` reads a file or its terminal, not a script on the command line.
 */
function scriptArgument(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] as string;
    if (word === '--') return null;
    if (word.startsWith('--')) continue;
    if (!word.startsWith('-')) return null;
    // `-o` takes the next word (`-o pipefail`).
    if (word === '-o' || word === '-O') {
      index += 1;
      continue;
    }
    if (word.slice(1).includes('c')) return args[index + 1] ?? null;
  }
  return null;
}

/** A Windows path in one comparable spelling: lower case, forward slashes, `C:\x` as the bridge form `/c/x`, no trailing slash. */
function windowsKey(path: string): string {
  let key = path.toLowerCase().replace(/\\/g, '/');
  const drive = /^([a-z]):(\/.*)?$/.exec(key);
  if (drive !== null) key = `/${drive[1] as string}${drive[2] ?? ''}`;
  key = key.replace(/\/{2,}/g, '/');
  return key.length > 1 ? trimTrailing(key, '/') : key;
}

function isWindowsHome(target: string): boolean {
  const lower = target.toLowerCase();
  return lower === '$home' || lower === '$env:userprofile' || lower === '~' || lower === '%userprofile%' || lower === '%homedrive%%homedir%';
}

/** Whether a Windows command's target is the top of a drive or the owner's home folder (spelled as a variable or as its path). */
function windowsTargetReason(raw: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  const target = unquote(raw);
  const key = windowsKey(target);
  const folder = key.endsWith('/*') ? key.slice(0, -2) : key;
  if (/^[a-z]:\\\*?$/i.test(target) || /^\/[a-z]$/.test(folder)) return 'delete_root';
  const spelled = folder.replace(/\/$/, '');
  if (isWindowsHome(spelled)) return 'delete_home';
  const home = homeOf(deps);
  if (home !== null && folder === windowsKey(home)) return 'delete_home';
  return null;
}

/** `Remove-Item -Recurse -Force $HOME` and friends: a deleter, a recurse switch, and a dangerous target. */
function powerShellReason(script: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  const words = script.split(/[\s;|&]+/i).filter((word) => word.length > 0);
  for (let index = 0; index < words.length; index += 1) {
    const word = (words[index] as string).toLowerCase();
    if (!POWERSHELL_DELETERS.has(word)) continue;
    let recursive = false;
    let dangerous: AlwaysAskCommandReason | null = null;
    for (const raw of words.slice(index + 1)) {
      const option = raw.toLowerCase();
      if (option.startsWith('-')) {
        if (option === '-r' || option.startsWith('-recurse')) recursive = true;
        continue;
      }
      dangerous ??= windowsTargetReason(raw, deps);
    }
    if (recursive && dangerous !== null) return dangerous;
  }
  return null;
}

/** `rd /s /q C:\` and `del /s /q %USERPROFILE%`: the cmd.exe shapes of the same accident. */
function cmdReason(script: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  const words = script.split(/\s+/).filter((word) => word.length > 0);
  for (let index = 0; index < words.length; index += 1) {
    const word = (words[index] as string).toLowerCase();
    if (!CMD_DELETERS.has(word)) continue;
    let recursive = false;
    let dangerous: AlwaysAskCommandReason | null = null;
    for (const raw of words.slice(index + 1)) {
      if (raw.startsWith('/') || raw.startsWith('-')) {
        if (raw.toLowerCase() === '/s' || raw.toLowerCase() === '-s') recursive = true;
        continue;
      }
      dangerous ??= windowsTargetReason(raw, deps);
    }
    if (recursive && dangerous !== null) return dangerous;
  }
  return null;
}

/**
 * Does this command look like deleting the owner's home folder or the top of
 * the disk — or does it hide a shell script this cannot read through? `null`
 * when none: a command it reads and finds ordinary never triggers, because a
 * seatbelt that cried wolf would be switched off. Never throws: the command
 * line is agent-supplied.
 */
export function alwaysAskCommand(input: AlwaysAskCommandInput, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  // Off the wire the words are the program's argv, not shell words: only one surrounding pair of quotes is taken off.
  const words = [input.cmd, ...(input.args ?? [])].map((raw) => unquote(raw));
  return commandReason(words, input.cwd, deps, 0);
}
