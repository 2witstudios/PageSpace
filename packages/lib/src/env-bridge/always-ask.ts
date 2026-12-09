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
import { trimTrailing } from './path-text';
import {
  CMD_SHELLS as CMD,
  ENV_ASSIGNMENT,
  UNREADABLE,
  POWERSHELL_SHELLS as POWERSHELL,
  SEATBELT_SHELLS,
  commandName,
  dequote,
  isRunner,
  isWrapperOrRunner,
  looksThrough,
  shellScriptArgument,
  skipWrapperOptions,
  SHELL_STRING_RUNNERS,
  splitCommands,
  stripKeywords,
  takesShortValue,
  unquote,
} from './shell-reader';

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
  /**
   * Other spellings of the SAME home folder — its real path when the configured one goes through a
   * link (`/home/me` -> `/var/home/me`). A command names a path lexically, as the owner's shell
   * spells it, so a target is compared with every spelling; `~` and `$HOME` expand to `homedir`.
   */
  readonly homeAliases?: readonly string[];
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
/** Every command word `posixArgvReason` reads: a deleter, `find` (`-delete`) and `rsync` (`--delete`). */
const DELETER_NAMES: ReadonlySet<string> = new Set([...POSIX_DELETERS, 'find', 'rsync']);
/** How many `sh -c` scripts deep the seatbelt reads; a script nested deeper asks (fail closed). */
const MAX_SCRIPT_DEPTH = 4;
/**
 * The most deleter words a runner's arguments are read at (`xargs printf %s rm rm rm …`): each read
 * scans the words after it, so the work stays bounded and a line with more asks.
 */
const MAX_RUNNER_DELETERS = 16;
const POWERSHELL_DELETERS = new Set(['remove-item', 'rm', 'ri', 'rmdir', 'del', 'erase']);
const CMD_DELETERS = new Set(['rd', 'rmdir', 'del', 'erase']);
/** `$HOME` / `${HOME}` at the start of a path, as a whole word or before a `/`. */
const HOME_VARIABLE = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/;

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

/** Every spelling of the home folder a target is compared with: the configured one, then its aliases. Unknown home ⇒ none. */
function homeSpellings(deps: AlwaysAskDeps): string[] {
  const home = homeOf(deps);
  if (home === null) return [];
  const aliases = (deps.homeAliases ?? []).filter((alias) => alias.length > 0).map((alias) => trimTrailing(alias, '/'));
  return [home, ...aliases];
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
  for (const spelling of homeSpellings(deps)) {
    const lower = spelling.toLowerCase();
    if (resolved === lower || resolved === `${lower}/*`) return 'delete_home';
  }
  return null;
}

function skipAssignments(words: readonly string[], from: number): number {
  let index = from;
  while (words[index] !== undefined && ENV_ASSIGNMENT.test(words[index] as string)) index += 1;
  return index;
}

/** The string `env -S` / `--split-string` is given (glued or as the next word), or `null`. Only env's own options are searched. */
function envSplitString(words: readonly string[], from: number): string | null {
  for (let index = from; index < words.length; index += 1) {
    const word = words[index] as string;
    if (word === '--' || !word.startsWith('-')) return null;
    if (word === '-S' || word === '--split-string') return words[index + 1] ?? null;
    if (word.startsWith('--split-string=')) return word.slice('--split-string='.length);
    if (!word.startsWith('--')) {
      const at = word.indexOf('S');
      if (at > 0) return at === word.length - 1 ? (words[index + 1] ?? null) : word.slice(at + 1);
      if (word.length === 2 && takesShortValue('env', word[1] as string)) index += 1;
    }
  }
  return null;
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
  /**
   * Did a wrapper in the chain hide where its command starts — a runner (`sudo`), or an option or
   * operand the strict (`subjects`) reading of the same table cannot place? Only then may the shell
   * be one word further than the lenient reading found it.
   */
  let uncertain = false;
  for (;;) {
    const word = words[index];
    if (word === undefined) break;
    const name = commandName(word);
    if (!looksThrough(name, 'seatbelt')) break;
    if (!looksThrough(name, 'subjects') || skipWrapperOptions(name, words, index + 1, 'subjects') === UNREADABLE) uncertain = true;
    if (name === 'env') {
      // `env -S 'rm -rf' ~` / `--split-string`: env splits the string into words and runs them with the
      // operands after its options appended — that whole argv is the command.
      const split = envSplitString(words, index + 1);
      if (split !== null) {
        const splitWords = splitCommands(split, 'seatbelt');
        if (splitWords === null) return 'unreadable_script';
        const operands = words.slice(skipAssignments(words, skipWrapperOptions('env', words, index + 1, 'seatbelt')));
        const reason = commandReason([...splitWords.flat().map((word) => dequote(word)), ...operands], cwd, deps, depth + 1) ?? scriptReason(split, cwd, deps, depth + 1);
        if (reason !== null) return reason;
      }
    }
    index = skipAssignments(words, skipWrapperOptions(name, words, index + 1, 'seatbelt'));
  }
  const program = words[index];
  if (program === undefined) return null;
  const name = commandName(program);
  const rest = words.slice(index + 1);
  if (SEATBELT_SHELLS.has(name)) {
    const script = shellScriptArgument(rest, 'seatbelt');
    if (script !== null) return scriptReason(script, cwd, deps, depth + 1);
  }
  if (POWERSHELL.has(name)) {
    const at = rest.findIndex((arg) => ['-c', '-command', '-commandwithargs'].includes(arg.toLowerCase()));
    const script = at === -1 ? undefined : rest[at + 1];
    return script === undefined || script.startsWith('-') ? null : powerShellReason(script, deps);
  }
  if (CMD.has(name)) {
    const at = rest.findIndex((arg) => arg.toLowerCase() === '/c' || arg.toLowerCase() === '/k');
    if (at === -1) return null;
    // One word after `/c` is the whole line cmd.exe reads. Several are argv words joined back into
    // that line, a word with a blank quoted so it stays one target (`C:\Users\Jane Doe`).
    const line = rest.slice(at + 1);
    return cmdReason(line.length === 1 ? (line[0] as string) : line.map((arg) => (/\s/.test(arg) && !arg.includes('"') ? `"${arg}"` : arg)).join(' '), deps);
  }
  // A wrapper option this does not know may have hidden the shell one word further, and a runner
  // the table has no options for (`setsid`, `stdbuf -oL`, `xargs`) runs a program named somewhere
  // in its arguments: the first shell after it that is handed a `-c` script is read too. Not when
  // every wrapper was read exactly and no runner follows: then a shell later on the line is an
  // ARGUMENT (`nice ls sh -c …` runs `ls`), and reading it would make the seatbelt disagree with
  // the subjects (LEN-37 property test).
  if (uncertain || isRunner(name)) {
    for (let at = start + 1; at < words.length; at += 1) {
      if (!SEATBELT_SHELLS.has(commandName(words[at] as string))) continue;
      const script = shellScriptArgument(words.slice(at + 1), 'seatbelt');
      if (script === null) continue;
      const reason = scriptReason(script, cwd, deps, depth + 1);
      if (reason !== null) return reason;
    }
  }
  // `su -c S`, `runuser USER -c S`, `sg GROUP S` hand a string to /bin/sh: every operand that may
  // be that string is read as a script (a user or group name reads as a harmless command).
  // The words are already the argv values, so the string is read as it is. A value may be glued
  // to its option (`-c'rm -rf ~'`, `-lcS`, `--command=S`, `--session-command=S`).
  if (SHELL_STRING_RUNNERS.has(name)) {
    for (const word of rest) {
      const glued = /^(?:--(?:session-)?command=|-[a-bd-zA-Z]*c(?=.))/.exec(word); // the FIRST `c`, as getopt reads it
      if (glued === null && word.startsWith('-')) continue;
      const reason = scriptReason(glued === null ? word : word.slice(glued[0].length), cwd, deps, depth + 1);
      if (reason !== null) return reason;
    }
  }
  // A runner the table has no options for runs a command somewhere in its arguments, after options
  // whose values it does not know (`setsid rm -rf ~`, `ionice -c 3 rm -rf ~`, `bwrap --bind / / rm
  // -rf ~`). Never miss it: a deleter word anywhere after the runner is read as the command, and the
  // first wrapper or runner after it (`setsid stdbuf -oL rm`, `xargs nice rm`) is read as a command
  // line of its own; when that finds nothing (the name was an option's value, as in `bwrap
  // --hostname timeout … rm`), the scan for a deleter word goes on. This may ask about a deleter that
  // is only an argument (`setsid -f ls rm -rf ~`); the seatbelt prefers asking to missing. A chain
  // deeper than a script may nest (`setsid setsid …`) asks rather than recursing without bound.
  if (isRunner(name)) {
    let readNested = false;
    /** Deleter words read so far: each read scans the words after it, so past a bound the line asks. */
    let deleters = 0;
    for (let at = index + 1; at < words.length; at += 1) {
      if (!readNested && isWrapperOrRunner(commandName(words[at] as string))) {
        readNested = true;
        if (depth >= MAX_SCRIPT_DEPTH) return 'unreadable_script';
        const reason = commandReason(words.slice(at), cwd, deps, depth + 1);
        if (reason !== null) return reason;
        continue;
      }
      if (!DELETER_NAMES.has(commandName(words[at] as string))) continue;
      if ((deleters += 1) > MAX_RUNNER_DELETERS) return 'unreadable_script';
      const reason = posixArgvReason(words, at, cwd, deps);
      if (reason !== null) return reason;
    }
  }
  return posixArgvReason(words, index, cwd, deps);
}

/**
 * The always-ask reason for one POSIX deleter line, or `null`. A deleter must carry a RECURSIVE
 * flag and name a dangerous target: `rm -f /etc/hosts` is not an accident this list exists for, and
 * `rm -rf build` is ordinary work.
 */
function posixArgvReason(words: readonly string[], commandAt: number, cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  // WHERE THE DELETER IS: the command word itself — behind a wrapper (`sudo -u root`, `timeout 5`,
  // `nice -n 5`), the command the wrapper runs once its options are consumed. A deleter word
  // anywhere else is an argument: `echo rm -rf ~` and `sudo grep rm -r ~` delete nothing.
  const locate = (isOne: (word: string) => boolean): number => {
    const at = words[commandAt];
    return at !== undefined && isOne(at) ? commandAt : -1;
  };
  const deleterAt = locate((word) => POSIX_DELETERS.has(commandName(word)));
  if (deleterAt === -1) {
    // Two other ways a sentence empties a folder. `find <folder> -delete` deletes the folder's
    // whole tree, and `rsync --delete <empty folder> <folder>` empties the destination.
    const findAt = locate((word) => commandName(word) === 'find');
    if (findAt !== -1) return findDeleteReason(words.slice(findAt + 1), cwd, deps);
    const rsyncAt = locate((word) => commandName(word) === 'rsync');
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

/** `find`'s options that come before its paths (`-H`, `-L`, `-P`, `-O3`; `-D` takes a value). */
const FIND_LEADING_OPTION = /^-(?:[HLP]|O\d*)$/;
/** `find`'s global options: they filter nothing, so they leave a `-delete` emptying the whole tree. The ones mapped to `true` take a value. */
const FIND_GLOBAL_OPTIONS: Readonly<Record<string, boolean>> = { '-mindepth': true, '-maxdepth': true, '-depth': false, '-d': false, '-xdev': false, '-mount': false, '-follow': false, '-noleaf': false, '-ignore_readdir_race': false, '-noignore_readdir_race': false, '-daystart': false, '-x': false };

/** `find` expressions that match every file, so they restrict nothing a following `-delete` removes. */
const FIND_MATCH_ALL = new Set(['-true', '-print', '-print0', '-ls']);
/** `find` name tests: with the pattern `*` they match every file. */
const FIND_NAME_TESTS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename']);

/**
 * `find <folder> … -delete` empties the folder only when nothing filters what it deletes: the paths,
 * then only global options (`-mindepth 1`, `-xdev`), then `-delete`. `find ~ -name '*.log' -delete`
 * deletes the log files, not home, and stays quiet.
 */
function findDeleteReason(args: readonly string[], cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  let index = 0;
  while (args[index] !== undefined) {
    const word = args[index] as string;
    if (FIND_LEADING_OPTION.test(word)) index += 1;
    else if (word === '-D') index += 2;
    else break;
  }
  const paths: string[] = [];
  while (args[index] !== undefined && !/^[-(!]/.test(args[index] as string)) {
    paths.push(args[index] as string);
    index += 1;
  }
  for (;;) {
    const word = args[index];
    if (word === undefined) return null;
    if (word === '-delete') break;
    // Tests that match everything filter nothing: `-true`, `-name '*'`, and actions that print.
    if (FIND_MATCH_ALL.has(word)) {
      index += 1;
      continue;
    }
    if (FIND_NAME_TESTS.has(word) && args[index + 1] !== undefined && unquote(args[index + 1] as string) === '*') {
      index += 2;
      continue;
    }
    const valued = FIND_GLOBAL_OPTIONS[word];
    if (valued === undefined) return null;
    index += valued ? 2 : 1;
  }
  for (const path of paths) {
    const reason = targetReason(ungroup(path), cwd, deps);
    if (reason !== null) return reason;
  }
  return null;
}

/**
 * The simple commands of a shell script, each with the folder it runs in. A script nested deeper
 * than `MAX_SCRIPT_DEPTH`, or one whose quotes do not close, cannot be read — and asks.
 */
function scriptReason(script: string, cwd: string, deps: AlwaysAskDeps, depth: number): AlwaysAskCommandReason | null {
  const commands = depth > MAX_SCRIPT_DEPTH ? null : splitCommands(script, 'seatbelt');
  if (commands === null) return 'unreadable_script';
  // `cd ~ && rm -rf .` deletes home: a later command acts in whatever folder an earlier `cd` left.
  const home = homeOf(deps);
  let dir = cwd;
  for (const tokens of commands) {
    const words = (stripKeywords(tokens, 'seatbelt') ?? []).map((raw) => dequote(raw));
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
  if (homeSpellings(deps).some((home) => folder === windowsKey(home))) return 'delete_home';
  return null;
}

/**
 * The words of a Windows command line, quote-aware: a quoted run (`'C:\Users\Jane Doe'`) stays in
 * its word with the quotes taken off, so a home folder with a blank is one target. `quotes` are the
 * quote characters the shell honours (PowerShell: both; cmd.exe: `"`); `separators` split words
 * outside quotes. An unclosed quote runs to the end of the line.
 */
function windowsWords(script: string, quotes: string, separators: RegExp): string[] {
  const words: string[] = [];
  let current = '';
  let started = false;
  let quote: string | null = null;
  for (const ch of script) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (quotes.includes(ch)) {
      quote = ch;
      started = true;
      continue;
    }
    if (separators.test(ch)) {
      if (started) words.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) words.push(current);
  return words;
}

/** `Remove-Item -Recurse -Force $HOME` and friends: a deleter, a recurse switch, and a dangerous target. */
function powerShellReason(script: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  const words = windowsWords(script, `'"`, /[\s;|&]/);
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
  const words = windowsWords(script, '"', /\s/);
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
