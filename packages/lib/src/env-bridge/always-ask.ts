/**
 * The always-ask list (LEN-9) — a small, closed SEATBELT that applies at
 * every access level, Full access included.
 *
 * Full access means "without asking". Two things still ask, because they are
 * the accidents nobody means to approve:
 *
 *   - a command this module RECOGNIZES as deleting the owner's home folder or
 *     the top of the disk (`rm -rf ~`, `sudo rm -rf /`, the same inside an
 *     `sh -c` script, and the Windows equivalents);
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
import { shellScriptCommands, SCRIPT_SHELLS, trimTrailing } from './decide-approval';

export const ALWAYS_ASK_COMMAND_REASONS = ['delete_home', 'delete_root'] as const;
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
  }
}

const POSIX_DELETERS = new Set(['rm']);
/** Words after which the next word is the command. */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin', 'exec']);
/** Control keywords that precede a command on the same line of a script. */
const LEADING_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '(', 'fi', 'done', ';']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const POWERSHELL = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const POWERSHELL_DELETERS = new Set(['remove-item', 'rm', 'ri', 'rmdir', 'del', 'erase']);
const CMD = new Set(['cmd', 'cmd.exe']);
const CMD_DELETERS = new Set(['rd', 'rmdir', 'del', 'erase']);

function basename(path: string): string {
  const index = path.lastIndexOf('/');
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

function isDotFolder(target: string): boolean {
  return target === '.' || /^\.\/+$/.test(target);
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

/** Whether a target is the top of the disk or the home folder. Unknown home ⇒ only the disk is decided. */
function targetReason(target: string, cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  if (target === '/' || target === '/*') return 'delete_root';
  if (isDotFolder(target) && cwd === '/') return 'delete_root';
  if (deps.homedir === null || deps.homedir.length === 0) return null;
  const home = trimTrailing(deps.homedir, '/').toLowerCase();
  // A trailing slash is not part of a directory's identity: `/Users/me/` deletes the same folder as `/Users/me`.
  const lower = trimTrailing(target, '/').toLowerCase();
  if (lower === '~' || lower === '~/*' || lower === '$home' || lower === '${home}' || lower === home || lower === `${home}/*`) return 'delete_home';
  if (isDotFolder(target) && cwd.toLowerCase() === home) return 'delete_home';
  return null;
}

/**
 * The always-ask reason for one POSIX command line (`argv`), or `null`. A
 * deleter must carry a RECURSIVE flag and name a dangerous target: `rm -f
 * /etc/hosts` is not an accident this list exists for, and `rm -rf build` is
 * ordinary work.
 */
function posixArgvReason(argv: readonly string[], cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  let index = 0;
  // Env assignments and wrappers, repeatedly (`sudo env X=1 timeout 5 rm …`).
  for (;;) {
    const word = argv[index];
    if (word === undefined) return null;
    const unwrapped = unquote(word);
    if (ENV_ASSIGNMENT.test(unwrapped)) {
      index += 1;
      continue;
    }
    if (WRAPPERS.has(unwrapped)) {
      index += 1;
      // A wrapper's own option and duration words (`timeout 5`, `nice -n 5`).
      while (argv[index] !== undefined && (argv[index] as string).startsWith('-')) index += 1;
      if (/^\d/.test(argv[index] ?? '')) index += 1;
      continue;
    }
    break;
  }
  const command = unquote(argv[index] ?? '');
  if (!POSIX_DELETERS.has(basename(command.replace(/^[({!]+/, '')))) return null;
  let recursive = false;
  let dangerous: AlwaysAskCommandReason | null = null;
  let optionsEnded = false;
  for (const raw of argv.slice(index + 1)) {
    const word = unquote(raw);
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

/** The same recognizer over every simple command of a shell script — the form agents actually send (`sh -c "…"`). */
function scriptReason(script: string, cwd: string, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  for (let tokens of shellScriptCommands(script)) {
    while (tokens.length > 0 && LEADING_KEYWORDS.has(tokens[0] as string)) tokens = tokens.slice(1);
    const reason = posixArgvReason(tokens, cwd, deps);
    if (reason !== null) return reason;
  }
  return null;
}

function isDriveRoot(target: string): boolean {
  return /^[a-z]:\\\*?$/i.test(target);
}

function isWindowsHome(target: string): boolean {
  const lower = target.toLowerCase();
  return lower === '$home' || lower === '$env:userprofile' || lower === '~' || lower === '%userprofile%' || lower === '%homedrive%%homedir%';
}

/** `Remove-Item -Recurse -Force $HOME` and friends: a deleter, a recurse switch, and a dangerous target. */
function powerShellReason(script: string): AlwaysAskCommandReason | null {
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
      if (isDriveRoot(raw)) dangerous ??= 'delete_root';
      else if (isWindowsHome(raw)) dangerous ??= 'delete_home';
    }
    if (recursive && dangerous !== null) return dangerous;
  }
  return null;
}

/** `rd /s /q C:\` and `del /s /q %USERPROFILE%`: the cmd.exe shapes of the same accident. */
function cmdReason(script: string): AlwaysAskCommandReason | null {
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
      if (isDriveRoot(raw)) dangerous ??= 'delete_root';
      else if (isWindowsHome(raw)) dangerous ??= 'delete_home';
    }
    if (recursive && dangerous !== null) return dangerous;
  }
  return null;
}

/**
 * Does this command look like deleting the owner's home folder or the top of
 * the disk? `null` when it does not — and `null` is always the answer when the
 * recognizer is unsure, because a seatbelt that cried wolf would be switched
 * off. Never throws: the command line is agent-supplied.
 */
export function alwaysAskCommand(input: AlwaysAskCommandInput, deps: AlwaysAskDeps): AlwaysAskCommandReason | null {
  const args = input.args ?? [];
  const program = basename(input.cmd).toLowerCase();
  if (SCRIPT_SHELLS.has(program) && args.length === 2 && (args[0] === '-c' || args[0] === '-lc' || args[0] === '-ec')) {
    return scriptReason(args[1] ?? '', input.cwd, deps);
  }
  if (POWERSHELL.has(program)) {
    const at = args.findIndex((arg) => ['-c', '-command', '-commandwithargs'].includes(arg.toLowerCase()));
    const script = at === -1 ? undefined : args[at + 1];
    return script === undefined || script.startsWith('-') ? null : powerShellReason(script);
  }
  if (CMD.has(program)) {
    const at = args.findIndex((arg) => arg.toLowerCase() === '/c' || arg.toLowerCase() === '/k');
    return at === -1 ? null : cmdReason(args.slice(at + 1).join(' '));
  }
  return posixArgvReason([input.cmd, ...args], input.cwd, deps);
}
