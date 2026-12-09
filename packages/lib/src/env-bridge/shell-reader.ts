/**
 * The ONE shell reader (LEN-37). Two consumers read the same command line:
 *
 *   - the always-ask SEATBELT (`always-ask.ts`) recognizes a command that
 *     deletes the home folder or the top of the disk. It must not MISS a
 *     command, so it reads leniently: an option it does not know is stepped
 *     over, and a substitution elsewhere in the script is an ordinary word.
 *   - the approval SUBJECTS (`approval-subjects.ts`) decide what a remembered
 *     approval covers. They must FAIL CLOSED, so they read strictly: any
 *     substitution, and any wrapper option the table cannot read, makes the
 *     line indirect.
 *
 * That difference is the `ReadPolicy` parameter, and it is the only one. The
 * tokenizer, the shell families, the keywords, the wrapper and runner table
 * and its option table live here once; neither consumer declares its own copy,
 * so a fix lands in both (every review round of #3115 found two forks of this
 * code disagreeing).
 *
 * Pure and total: no I/O, never throws. Every scan is linear.
 */
import { basename } from './path-text';

/** How a consumer reads: `seatbelt` never misses a command; `subjects` fails closed. */
export type ReadPolicy = 'seatbelt' | 'subjects';

/** A wrapper whose options could not be read under the `subjects` policy: what it runs is unknown. */
export const UNREADABLE = 'unreadable' as const;
export type Unreadable = typeof UNREADABLE;

// ---- shells -----------------------------------------------------------------

/**
 * Every shell this module knows by name, by family:
 *   - `posix`: its `-c` script is read by both consumers (the subjects only for
 *     a system shell at the top of a direct exec);
 *   - `fish`: the seatbelt reads its `-c` script as POSIX words;
 *   - `powershell`, `cmd`: the seatbelt reads their scripts in their own shapes;
 *   - `unread`: a shell neither consumer reads, that still runs any text it is
 *     handed (the Windows names of POSIX shells — Git Bash, MSYS — included).
 * To the subjects every one of them is a nested shell (LEN-25, LEN-38).
 */
export type ShellFamily = 'posix' | 'fish' | 'powershell' | 'cmd' | 'unread';

export const SHELL_FAMILIES: Readonly<Record<string, ShellFamily>> = {
  sh: 'posix', bash: 'posix', zsh: 'posix', dash: 'posix', ksh: 'posix',
  fish: 'fish',
  powershell: 'powershell', 'powershell.exe': 'powershell', pwsh: 'powershell', 'pwsh.exe': 'powershell',
  cmd: 'cmd', 'cmd.exe': 'cmd',
  csh: 'unread', tcsh: 'unread', mksh: 'unread', ash: 'unread', yash: 'unread', rbash: 'unread', nu: 'unread', elvish: 'unread', xonsh: 'unread', 'bash.exe': 'unread', 'sh.exe': 'unread', 'pwsh-preview': 'unread',
};

function shellsOf(...families: readonly ShellFamily[]): ReadonlySet<string> {
  return new Set(Object.keys(SHELL_FAMILIES).filter((name) => families.includes(SHELL_FAMILIES[name] as ShellFamily)));
}

/** The POSIX shells whose `-c` script both consumers read. */
export const SCRIPT_SHELLS: ReadonlySet<string> = shellsOf('posix');
/** The POSIX-like shells whose `-c` script the always-ask seatbelt reads: `SCRIPT_SHELLS` and `fish`. */
export const SEATBELT_SHELLS: ReadonlySet<string> = shellsOf('posix', 'fish');
/** PowerShell, by every name the seatbelt reads its `-c`/`-Command` script under. */
export const POWERSHELL_SHELLS: ReadonlySet<string> = shellsOf('powershell');
/** cmd.exe, by every name the seatbelt reads its `/c`/`/k` line under. */
export const CMD_SHELLS: ReadonlySet<string> = shellsOf('cmd');
/**
 * Shells the seatbelt does NOT read a script for, but that still run any text they
 * are handed: to the approval reader they are nested shells like any other, so
 * one remembered `tcsh -c 'ls'` cannot cover `tcsh -c '<anything>'` (LEN-38
 * review).
 */
export const UNREAD_SHELLS: ReadonlySet<string> = shellsOf('unread');
/**
 * Every shell this module knows by name (LEN-38). The approval reader treats
 * every name here as a nested shell (indirect, never remembered), except a
 * system POSIX shell at the top of a direct exec, whose `-c` script it reads
 * for programs. The seatbelt reads the scripts handed to `SEATBELT_SHELLS`,
 * PowerShell and cmd.exe, and treats a here-document fed to any of them as a
 * script. Add a shell to `SHELL_FAMILIES` and both consumers see it.
 */
export const NESTED_SHELLS: ReadonlySet<string> = shellsOf('posix', 'fish', 'powershell', 'cmd', 'unread');

/**
 * The `-c` script a shell is handed in `args` (the words after the shell), or
 * `null` when it is driven any other way (a script FILE, stdin).
 *   - `seatbelt`: after the first short option that contains `c` (`-c`, `-lc`,
 *     `-xc`, `-o pipefail -c`), wherever the options put it.
 *   - `subjects`: only the exact shapes `-c S`, `-lc S`, `-ec S` with nothing
 *     after the script; any other shape is not read (and so is indirect).
 */
export function shellScriptArgument(args: readonly string[], policy: ReadPolicy): string | null {
  if (policy === 'subjects') {
    if (args.length !== 2) return null;
    return args[0] === '-c' || args[0] === '-lc' || args[0] === '-ec' ? (args[1] as string) : null;
  }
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

// ---- words ------------------------------------------------------------------

export const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_NAME = /^[A-Za-z_]\w*$/;

/**
 * Variables that change WHICH program a name runs (`PATH`) or what it loads
 * before its own code (`LD_*`, `DYLD_*`; `BASH_ENV`/`ENV` for a shell). With one
 * of them set, the name on the line no longer says what runs.
 */
export function redirectsProgram(name: string): boolean {
  return name === 'PATH' || name === 'BASH_ENV' || name === 'ENV' || name.startsWith('LD_') || name.startsWith('DYLD_');
}

/** Strip one matching pair of surrounding quotes, the way the shell would. */
export function unquote(word: string): string {
  if (word.length >= 2) {
    const first = word[0] as string;
    if ((first === '"' || first === "'") && word[word.length - 1] === first) return word.slice(1, -1);
  }
  return word;
}

/** The ANSI-C escapes `$'…'` takes (an own-property lookup: `Object.create(null)`); any other `\x` stays as written. */
const ANSI_ESCAPES: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' });

/**
 * The ANSI-C escape whose letter is at `word[at]` (just after the backslash): the text it stands
 * for and where it ends. Hex `\xHH`, octal `\NNN`, `\uHHHH`, `\UHHHHHHHH` and `\cX` are decoded
 * (`$'\x2f'` is `/`); any other `\x` stays as written.
 */
function ansiEscape(word: string, at: number): { readonly text: string; readonly end: number } {
  const letter = word[at] as string;
  const digits = (from: number, max: number, pattern: RegExp): string => {
    let end = from;
    while (end < word.length && end - from < max && pattern.test(word[end] as string)) end += 1;
    return word.slice(from, end);
  };
  const codePoint = (text: string, radix: number, end: number): { readonly text: string; readonly end: number } => {
    const value = Number.parseInt(text, radix);
    return { text: value <= 0x10ffff ? String.fromCodePoint(value) : '', end };
  };
  if (letter === 'x') {
    const hex = digits(at + 1, 2, /[0-9a-fA-F]/);
    if (hex.length > 0) return codePoint(hex, 16, at + 1 + hex.length);
  }
  if (letter === 'u' || letter === 'U') {
    const hex = digits(at + 1, letter === 'u' ? 4 : 8, /[0-9a-fA-F]/);
    if (hex.length > 0) return codePoint(hex, 16, at + 1 + hex.length);
  }
  if (/[0-7]/.test(letter)) {
    const octal = digits(at, 3, /[0-7]/);
    return codePoint(octal, 8, at + octal.length);
  }
  // `\c` before the closing quote takes nothing: bash keeps the backslash and the quote ends.
  if (letter === 'c' && word[at + 1] === "'") return { text: '\\', end: at + 1 };
  if (letter === 'c' && at + 1 < word.length) return { text: String.fromCharCode((word.charCodeAt(at + 1) & 0x1f) >>> 0), end: at + 2 };
  return { text: ANSI_ESCAPES[letter] ?? `\\${letter}`, end: at + 1 };
}

/**
 * A word of a shell script as the shell hands it to the program: every quote removed wherever it
 * sits (`"$HOME"/*` is `$HOME/*`) and backslash escapes taken (`\"` inside double quotes is `"`), so
 * a nested `-c` script arrives as the script it is.
 */
export function dequote(word: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      continue;
    }
    // A line continuation (backslash, newline) vanishes, outside single quotes.
    if (ch === '\\' && word[i + 1] === '\n') {
      i += 1;
      continue;
    }
    // ANSI-C quoting: `$'…'` with its escapes (`\'`, `\n`, `\t`, …) taken.
    // bash cuts the text off at a NUL (`$'/x\0yy'` is `/x`) and reads on after the closing quote.
    if (quote === null && ch === '$' && word[i + 1] === "'") {
      let j = i + 2;
      let cut = false;
      for (; j < word.length && word[j] !== "'"; j += 1) {
        let text = word[j] as string;
        if (word[j] === '\\' && j + 1 < word.length) {
          const decoded = ansiEscape(word, j + 1);
          text = decoded.text;
          j = decoded.end - 1;
        }
        if (cut) continue;
        const nul = text.indexOf('\0');
        if (nul !== -1) cut = true;
        out += nul === -1 ? text : text.slice(0, nul);
      }
      i = j;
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

/** A command word as the seatbelt compares it: any leading `(`, `{` or `!` taken off (`( rm …`, `! rm …`), the directory dropped, lower case. */
export function commandName(word: string): string {
  return basename(word.replace(/^[({!]+/, '')).toLowerCase();
}

// ---- keywords ---------------------------------------------------------------

/**
 * The control words of a simple command's line, by role:
 *   - `leads`: precedes the command on the same line (`if rm …`, `! rm …`);
 *   - `closes`: ends a construct and is not a command (`fi`, `done`, `}`);
 *   - `both`: either (`then rm …`, or a bare `else`).
 */
export const SHELL_KEYWORDS: Readonly<Record<string, 'leads' | 'closes' | 'both'>> = {
  if: 'leads', elif: 'leads', while: 'leads', until: 'leads', '!': 'leads', '{': 'leads', '(': 'leads',
  then: 'both', else: 'both', do: 'both',
  fi: 'closes', done: 'closes', esac: 'closes', '}': 'closes', ')': 'closes',
};

/** The keyword role of `word`, own entries only: `constructor` or `toString` is a word, never a keyword. */
function keywordRole(word: string): 'leads' | 'closes' | 'both' | undefined {
  return Object.prototype.hasOwnProperty.call(SHELL_KEYWORDS, word) ? SHELL_KEYWORDS[word] : undefined;
}

function leadsCommand(word: string): boolean {
  const role = keywordRole(word);
  return role === 'leads' || role === 'both';
}

function standsAlone(word: string): boolean {
  const role = keywordRole(word);
  return role === 'closes' || role === 'both';
}

/**
 * One simple command's words from its command word on, the control keywords
 * around it taken off.
 *   - `seatbelt`: every keyword before the command word.
 *   - `subjects`: the keywords before it (also glued: `(cmd`, `!cmd` — NOT `{cmd`,
 *     which is brace expansion the command-word allowlist must see intact), every
 *     closing keyword anywhere, and a trailing `)`/`}` on any word; `null` when
 *     the command runs no program (pure syntax, `for x in …`).
 */
export function stripKeywords(tokens: readonly string[], policy: ReadPolicy): string[] | null {
  let at = 0;
  if (policy === 'seatbelt') {
    while (at < tokens.length && keywordRole(tokens[at] as string) !== undefined) at += 1;
    return tokens.slice(at);
  }
  /** Characters of `tokens[at]` already taken off as a glued `(` or `!`. */
  let glued = 0;
  while (at < tokens.length) {
    const head = (tokens[at] as string).slice(glued);
    if (leadsCommand(head)) {
      at += 1;
      glued = 0;
      continue;
    }
    if ((head.startsWith('(') || head.startsWith('!')) && head.length > 1) {
      glued += 1;
      continue;
    }
    break;
  }
  let rest = at < tokens.length ? [(tokens[at] as string).slice(glued), ...tokens.slice(at + 1)] : [];
  rest = rest.filter((token) => !standsAlone(token)).map((token) => trimClosers(token)).filter((token) => token.length > 0);
  if (rest.length === 0) return null;
  if (rest[0] === 'for' || rest[0] === 'select' || rest[0] === 'function') return null;
  return rest;
}

/** A word without the `)` / `}` a group leaves on it — a backwards walk, never a `[…]+$` regex. */
function trimClosers(word: string): string {
  let end = word.length;
  while (end > 0 && (word[end - 1] === ')' || word[end - 1] === '}')) end -= 1;
  return end === word.length ? word : word.slice(0, end);
}

// ---- wrappers and runners ---------------------------------------------------

interface Validator {
  test(value: string): boolean;
}
const ANY: Validator = { test: () => true };
const INTEGER = /^[-+]?\d+$/;
export const DURATION = /^\d+(\.\d+)?[smhd]?$/;
const SIGNAL = /^\w+$/;
const UNSET_NAME: Validator = { test: (name) => ENV_NAME.test(name) && !redirectsProgram(name) };

/**
 * One option of a wrapper or runner. `short` is the letter (`-u`), `long` the
 * whole word (`--user`); a valued option takes the next word, a value glued to
 * the short letter (`-n5`), or `--long=value`.
 *
 * `subjects` is how the strict reader reads it: absent ⇒ the option makes the
 * line UNREADABLE (it changes what runs, or how the program is looked up);
 * present ⇒ the option is read, and its value must pass the check. The seatbelt
 * reads every option here — and steps over any it does not know.
 */
export interface WrapperOption {
  readonly short?: string;
  readonly long?: string;
  readonly takesValue: boolean;
  readonly subjects?: Validator;
}

/**
 * A program that runs another program:
 *   - `wrapper`: runs the command after its own options. Both consumers look
 *     through it to that command.
 *   - `runner`: runs a program named somewhere in its arguments. The subjects
 *     never key on it (at most its exact line), and check every argument; the
 *     seatbelt looks through it only when its `options` are listed.
 */
export interface CommandWrapper {
  readonly role: 'wrapper' | 'runner';
  readonly options?: readonly WrapperOption[];
  /** `nice -5`: a bare negative number is an option. */
  readonly bareNumber?: boolean;
  /** `env -` is `env -i`: a lone `-` is an option (one that clears the environment). */
  readonly loneDash?: boolean;
  /** `timeout [options] DURATION command`. */
  readonly operand?: 'duration';
}

export const COMMAND_WRAPPERS: Readonly<Record<string, CommandWrapper>> = {
  // `env -i` / `env -` / `env -u PATH` / `-C` / `-S` change how env LOOKS UP or
  // BUILDS the command (a default search path, another folder, a split string),
  // so the name on the line no longer pins what runs: unreadable to the subjects.
  // `-u` of a variable that does not steer lookup is read.
  env: {
    role: 'wrapper',
    loneDash: true,
    options: [
      { short: 'u', long: '--unset', takesValue: true, subjects: UNSET_NAME },
      { short: 'C', long: '--chdir', takesValue: true },
      { short: 'S', long: '--split-string', takesValue: true },
      { short: 'i', long: '--ignore-environment', takesValue: false },
    ],
  },
  nice: { role: 'wrapper', bareNumber: true, options: [{ short: 'n', long: '--adjustment', takesValue: true, subjects: INTEGER }] },
  timeout: {
    role: 'wrapper',
    operand: 'duration',
    options: [
      { short: 's', long: '--signal', takesValue: true, subjects: SIGNAL },
      { short: 'k', long: '--kill-after', takesValue: true, subjects: DURATION },
      { short: 'v', long: '--verbose', takesValue: false, subjects: ANY },
      { long: '--preserve-status', takesValue: false, subjects: ANY },
      { long: '--foreground', takesValue: false, subjects: ANY },
    ],
  },
  time: {
    role: 'wrapper',
    options: [
      { short: 'p', takesValue: false, subjects: ANY },
      { short: 'f', long: '--format', takesValue: true },
      { short: 'o', long: '--output', takesValue: true },
    ],
  },
  command: { role: 'wrapper', options: [{ short: 'p', takesValue: false, subjects: ANY }] },
  nohup: { role: 'wrapper', options: [] },
  builtin: { role: 'wrapper', options: [] },
  sudo: {
    role: 'runner',
    options: [
      { short: 'C', long: '--close-from', takesValue: true },
      { short: 'D', long: '--chdir', takesValue: true },
      { short: 'g', long: '--group', takesValue: true },
      { short: 'p', long: '--prompt', takesValue: true },
      { short: 'R', long: '--chroot', takesValue: true },
      { short: 'r', long: '--role', takesValue: true },
      { short: 'T', long: '--command-timeout', takesValue: true },
      { short: 't', long: '--type', takesValue: true },
      { short: 'U', long: '--other-user', takesValue: true },
      { short: 'u', long: '--user', takesValue: true },
      { long: '--host', takesValue: true },
    ],
  },
  doas: {
    role: 'runner',
    options: [
      { short: 'C', takesValue: true },
      { short: 'u', takesValue: true },
    ],
  },
  exec: { role: 'runner', options: [{ short: 'a', takesValue: true }] },
  xargs: { role: 'runner' },
  parallel: { role: 'runner' },
  stdbuf: { role: 'runner' },
  setsid: { role: 'runner' },
  ionice: { role: 'runner' },
  taskset: { role: 'runner' },
  chrt: { role: 'runner' },
  flock: { role: 'runner' },
  unbuffer: { role: 'runner' },
  chroot: { role: 'runner' },
  nsenter: { role: 'runner' },
  busybox: { role: 'runner' },
  caffeinate: { role: 'runner' },
  arch: { role: 'runner' },
  // Programs that run the command in their arguments in a changed process, user or namespace.
  // (Programs that hand a STRING to a shell — `script -c`, `ssh host cmd`, `tmux`, `screen`, `wsl` —
  // are LEN-41.)
  strace: { role: 'runner' },
  ltrace: { role: 'runner' },
  valgrind: { role: 'runner' },
  unshare: { role: 'runner' },
  'systemd-run': { role: 'runner' },
  firejail: { role: 'runner' },
  bwrap: { role: 'runner' },
  'sandbox-exec': { role: 'runner' },
  runuser: { role: 'runner' },
  setpriv: { role: 'runner' },
  sg: { role: 'runner' },
  pkexec: { role: 'runner' },
  fakeroot: { role: 'runner' },
  prlimit: { role: 'runner' },
  numactl: { role: 'runner' },
  cpulimit: { role: 'runner' },
  cgexec: { role: 'runner' },
  chpst: { role: 'runner' },
  eatmydata: { role: 'runner' },
  nocache: { role: 'runner' },
  torsocks: { role: 'runner' },
  proxychains: { role: 'runner' },
  proxychains4: { role: 'runner' },
  'xvfb-run': { role: 'runner' },
  'dbus-launch': { role: 'runner' },
  rlwrap: { role: 'runner' },
  catchsegv: { role: 'runner' },
};

function wrapperEntry(name: string): CommandWrapper | undefined {
  return Object.prototype.hasOwnProperty.call(COMMAND_WRAPPERS, name) ? COMMAND_WRAPPERS[name] : undefined;
}

/** Is `name` a wrapper or a runner — a program that runs another one? */
export function isWrapperOrRunner(name: string): boolean {
  return wrapperEntry(name) !== undefined;
}

/** Is `name` a runner: never the program an approval is keyed on? */
export function isRunner(name: string): boolean {
  return wrapperEntry(name)?.role === 'runner';
}

/**
 * Does the consumer read through `name` to the command after its options?
 * The seatbelt: every entry whose options are listed. The subjects: wrappers only.
 */
export function looksThrough(name: string, policy: ReadPolicy): boolean {
  const entry = wrapperEntry(name);
  if (entry === undefined) return false;
  return policy === 'seatbelt' ? entry.options !== undefined : entry.role === 'wrapper';
}

/** Does `letter` name a short option of `wrapper` that takes a value? */
export function takesShortValue(wrapper: string, letter: string): boolean {
  return (wrapperEntry(wrapper)?.options ?? []).some((option) => option.takesValue && option.short === letter);
}

/**
 * The index of the first word after a wrapper's own options (`words[from]` is
 * the first word after the wrapper), each option's VALUE consumed too —
 * `nice -n 5 ./x` runs `./x`, not `5`.
 *   - `seatbelt`: an unknown option is stepped over (as a flag), and so is a
 *     duration that looks like one; never unreadable.
 *   - `subjects`: an option the table does not read, or a value that fails its
 *     check, is `unreadable`.
 */
export function skipWrapperOptions(wrapper: string, words: readonly string[], from: number, policy: 'seatbelt'): number;
export function skipWrapperOptions(wrapper: string, words: readonly string[], from: number, policy: ReadPolicy): number | Unreadable;
export function skipWrapperOptions(wrapper: string, words: readonly string[], from: number, policy: ReadPolicy): number | Unreadable {
  const entry = wrapperEntry(wrapper);
  const options = entry?.options;
  if (policy === 'subjects' && (entry === undefined || options === undefined)) return UNREADABLE;
  let index = from;
  for (;;) {
    const word = words[index];
    if (word === undefined) break;
    if (word === '-' && entry?.loneDash === true) {
      if (policy === 'subjects') return UNREADABLE;
      index += 1;
      continue;
    }
    if (!word.startsWith('-') || word === '-') break;
    if (word === '--') {
      // `--` ends the options; `timeout -- 5s rm …` still takes its DURATION next.
      index += 1;
      break;
    }
    const width = policy === 'seatbelt' ? lenientWidth(options ?? [], words, index) : strictWidth(entry as CommandWrapper, words, index);
    if (width === 0) return UNREADABLE;
    index += width;
  }
  if (entry?.operand === 'duration') {
    const duration = words[index];
    if (policy === 'seatbelt') {
      if (duration !== undefined && /^\d/.test(duration)) index += 1;
    } else {
      if (duration === undefined || !DURATION.test(duration)) return UNREADABLE;
      index += 1;
    }
  }
  return index;
}

/**
 * The seatbelt's width of the option at `words[index]`: a long option takes the
 * next word when it is valued and not written `--name=value`; in a short cluster
 * (`-Eu root`, `-uroot`) the first valued letter takes the rest of the word, or
 * the next word when it ends the cluster. Anything else is one word.
 */
function lenientWidth(options: readonly WrapperOption[], words: readonly string[], index: number): number {
  const word = words[index] as string;
  if (word.startsWith('--')) {
    return !word.includes('=') && options.some((option) => option.takesValue && option.long === word) ? 2 : 1;
  }
  const cluster = word.slice(1);
  const at = [...cluster].findIndex((ch) => options.some((option) => option.takesValue && option.short === ch));
  return at !== -1 && at === cluster.length - 1 ? 2 : 1;
}

/** The subjects' width of the option at `words[index]` (itself and its value), or 0 when it cannot be read. */
function strictWidth(entry: CommandWrapper, words: readonly string[], index: number): number {
  const word = words[index] as string;
  if (entry.bareNumber === true && /^-\d+$/.test(word)) return 1;
  for (const option of entry.options ?? []) {
    const short = option.short === undefined ? undefined : `-${option.short}`;
    const valid = option.subjects;
    if (!option.takesValue) {
      if (word === short || word === option.long) return valid === undefined ? 0 : 1;
      continue;
    }
    if (word === short || word === option.long) {
      const value = words[index + 1];
      return valid !== undefined && value !== undefined && valid.test(value) ? 2 : 0;
    }
    if (option.long !== undefined && word.startsWith(`${option.long}=`)) return valid !== undefined && valid.test(word.slice(option.long.length + 1)) ? 1 : 0;
    if (short !== undefined && word.startsWith(short) && word.length > short.length) return valid !== undefined && valid.test(word.slice(short.length)) ? 1 : 0;
  }
  return 0;
}

// ---- the tokenizer ----------------------------------------------------------

/**
 * Programs that hand a STRING to `/bin/sh` rather than running their argv: `su -c S`,
 * `runuser USER -c S`, `sg GROUP S`. With no command they start a shell that reads its input.
 * (Remote and multiplexer ones — `ssh`, `script -c`, `tmux`, `screen`, `wsl` — are LEN-41.)
 */
export const SHELL_STRING_RUNNERS: ReadonlySet<string> = new Set(['su', 'runuser', 'sg']);

/** Does a command on a here-document's line run text as a script — a shell, `eval` or `source`, anywhere among its words (`sudo bash`)? */
function runsTextAsScript(words: readonly string[]): boolean {
  const names = words.map((word) => commandName(dequote(word)));
  if (names.some((name) => NESTED_SHELLS.has(name) || name === 'source' || name === '.' || name === 'eval' || SHELL_STRING_RUNNERS.has(name))) return true;
  // `sudo -s`, `sudo -i`, `sudo --shell`, `sudo --login`, `doas -s` (also in a cluster: `-si`) run a shell that reads its input as the script.
  return names.some((name) => name === 'sudo' || name === 'doas') && names.some((name) => /^-[a-z]*[si]/i.test(name) || /^--(shell|login)(=|$)/.test(name));
}

/** Does a substitution — `$(…)`, `${…}`, a backtick, or (outside quotes) `<(…)` / `>(…)` — start at `script[i]`? */
function substitutesAt(script: string, i: number, quoted: boolean): boolean {
  const ch = script[i];
  const next = script[i + 1];
  if (ch === '`') return true;
  if (ch === '$' && (next === '(' || next === '{' || next === '[')) return true;
  // ANSI-C quoting (`$'…'`) has escapes of its own (`\'` does not close it): the subjects do not read it.
  if (!quoted && ch === '$' && next === "'") return true;
  return !quoted && (ch === '<' || ch === '>') && next === '(';
}

/** The end (exclusive) of the ANSI-C quoted run `$'…'` that starts at `script[i]`, or `null` when it never closes. A backslash escapes the next character, `\'` included. */
function ansiQuoteEnd(script: string, i: number): number | null {
  for (let j = i + 2; j < script.length; j += 1) {
    if (script[j] === '\\') j += 1;
    else if (script[j] === "'") return j + 1;
  }
  return null;
}

/**
 * One shell word starting at `script[from]`, read the way the shell reads it: up to the first
 * unquoted blank or operator, quotes (`'…'`, `"…"`, `$'…'`) and backslash escapes kept inside it.
 * `null` when a quote does not close before the line ends.
 */
function readWord(script: string, from: number): { readonly raw: string; readonly end: number } | null {
  let at = from;
  while (at < script.length) {
    const ch = script[at] as string;
    if (ch === '\\' && at + 1 < script.length) {
      at += 2;
      continue;
    }
    if (ch === '$' && script[at + 1] === "'") {
      const end = ansiQuoteEnd(script, at);
      if (end === null || script.slice(at, end).includes('\n')) return null;
      at = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      // Inside double quotes a backslash escapes the next character (`<<"E\"F"` is `E"F`), as `dequote` reads it.
      let close = at + 1;
      while (close < script.length && script[close] !== ch) close += ch === '"' && script[close] === '\\' ? 2 : 1;
      if (close >= script.length || script.slice(at, close).includes('\n')) return null;
      at = close + 1;
      continue;
    }
    // A carriage return is a word character to the shell: `<<EOF\r` has the delimiter `EOF\r`.
    if (/[ \t\n;|&<>()]/.test(ch)) break;
    at += 1;
  }
  return { raw: script.slice(from, at), end: at };
}

/** Does a here-document body line hold substitution text? Checked whatever the delimiter's quoting (fail closed). */
function lineSubstitutes(line: string): boolean {
  return line.includes('`') || line.includes('$(') || line.includes('${');
}

/** A `$` the shell expands to a plain value: a name, a digit or a special parameter (`$HOME`, `$1`, `$?`). */
/** A line ending in an odd run of backslashes: the last one joins it to the next line. */
const CONTINUED_LINE = /(?:^|[^\\])(?:\\\\)*\\$/;
/** After a `$`, what can run a command: `$(`, `$[`, `$'`, `$"`, and `${` unless it is `${NAME}`. */
const EXPANDING_DOLLAR = /^\$(?:[([\'"]|\{(?![A-Za-z_][A-Za-z0-9_]*\}|[0-9]+\}|[@*#?$!-]\}))/;

/**
 * Under `subjects`, does an UNQUOTED here-document body line expand anything beyond a plain
 * variable (`$NAME`, `${NAME}`, `$1`, `$?`) or a literal `$`? A backtick, `$(`, `$[`, `$'`, `$"`
 * and any other `${…}` can run a command — an arithmetic `$[x]` evaluates `x='a[$(rm x)]'`.
 */
function unquotedLineExpands(line: string): boolean {
  if (line.includes('`')) return true;
  for (let i = line.indexOf('$'); i !== -1; i = line.indexOf('$', i + 1)) {
    if (EXPANDING_DOLLAR.test(line.slice(i))) return true;
  }
  return false;
}

/**
 * The simple commands of a script, each as its words with quotes and
 * backslashes kept on the word (`dequote` takes them off), or `null` when the
 * script cannot be read:
 *   - a quote never closes, a here-document's delimiter line never comes, or a
 *     `<<` inside a bare `((` cannot be told from a shift;
 *   - a here-document or here-string is fed to a shell, `eval` or `source` (it
 *     IS a script, which this does not follow);
 *   - under `subjects` only: any substitution, quoted or not, or substitution
 *     text in a here-document body — a script that runs something the reader
 *     cannot see must never be covered by a program approval.
 *
 * Commands split on `;`, `|`, `&` and newlines outside quotes; words on blanks
 * outside quotes. A backslash outside single quotes escapes the next character,
 * so the `'\''` idiom a nested script is quoted with stays one word. A `#` that
 * starts a word comments out the rest of the line; here-document bodies are data.
 * Under `seatbelt` a substitution is kept as ordinary word characters: the
 * seatbelt must not MISS a command because of one elsewhere.
 */
export function splitCommands(script: string, policy: ReadPolicy): string[][] | null {
  const strict = policy === 'subjects';
  const commands: string[][] = [];
  let words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  /** Here-documents opened on the current line, read once it ends: their bodies are data, not commands. */
  let heredocs: { readonly delimiter: string; readonly stripTabs: boolean; readonly quoted: boolean }[] = [];
  /** Where the commands of the current line start: a here-document is fed to whatever its line runs. */
  let lineStart = 0;
  /** Parentheses open since an arithmetic `((` / `$((` (0 outside one): a `<<` inside it is a shift, not a here-document. A subshell `(` or `$(` does not count. */
  let arithmetic = 0;
  /** The open arithmetic began with a bare `((` (not `$((`): in dash that is two subshells. */
  let bareDoubleParen = false;
  /** A here-string (`<<<`) on the current line: fed to a shell, it is a script this does not follow. */
  let hereString = false;
  /** Brackets open since bash's legacy arithmetic `$[` (0 outside one): a `<<` inside it is a shift. */
  let bracketArithmetic = 0;
  /** Braces open since a parameter expansion `${` (0 outside one): a `<<` inside it is text, not a here-document. */
  let parameterBraces = 0;
  /** The open double quote holds a `$(` or backtick: to the shell that is a full command list. */
  let quoteSubstitutes = false;
  /** Is there a line after `script[i]`? (One search for the whole script, not one per `<<`.) */
  const lastNewline = script.lastIndexOf('\n');
  /** The line ended on `|` or `&` with no command after it: the pipeline goes on after the here-document body. */
  let pipeOpen = false;
  /** A here-document fed a pipeline that continues after its body: the next line's commands read it too. */
  let fedForward = false;
  const endWord = (): void => {
    if (current.length > 0) {
      words.push(current);
      pipeOpen = false;
    }
    current = '';
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] as string;
    // A here-document's body (`cat > notes.md <<'EOF'` … `EOF`) starts after the line that opened it.
    // An apostrophe in it (`It's done`) is text, never a quote.
    if (ch === '\n' && quote === null && heredocs.length > 0) {
      endWord();
      if (words.length > 0) commands.push(words);
      words = [];
      if (commands.slice(lineStart).some(runsTextAsScript)) return null;
      hereString = false;
      // `cat <<EOF |` ⏎ body ⏎ `EOF` ⏎ `bash`: the command after the body is still fed the document.
      const continued = pipeOpen;
      let at = i + 1;
      for (const { delimiter, stripTabs, quoted } of heredocs) {
        let closed = false;
        for (;;) {
          if (at >= script.length) break;
          // In an UNQUOTED body a backslash-newline joins lines before the shell matches the
          // delimiter (`EO\` ⏎ `F` is `EOF`) or expands (`$\` ⏎ `(…)` is a substitution). An even
          // run of backslashes (`foo\\`) is escaped backslashes, not a continuation.
          let line = '';
          let pieces = 0;
          for (;;) {
            pieces += 1;
            const end = script.indexOf('\n', at);
            const physical = script.slice(at, end === -1 ? script.length : end);
            at = end === -1 ? script.length : end + 1;
            const joins = !quoted && end !== -1 && CONTINUED_LINE.test(physical);
            line += joins ? physical.slice(0, -1) : physical;
            if (!joins) break;
          }
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
            // bash and zsh close the body at a joined delimiter (`EO\` ⏎ `F`); dash matches physical
            // lines only and reads on. Where the next command starts depends on the shell: unreadable.
            if (pieces > 1) return null;
            closed = true;
            break;
          }
          if (strict && (quoted ? lineSubstitutes(line) : unquotedLineExpands(line))) return null;
        }
        // A delimiter line that never comes: what was skipped may not be a body at all.
        if (!closed) return null;
      }
      heredocs = [];
      if (continued) fedForward = true;
      else lineStart = commands.length;
      i = at - 1;
      continue;
    }
    if (quote === null) {
      if (ch === '(' && arithmetic === 0 && script[i + 1] === '(') {
        bareDoubleParen = script[i - 1] !== '$';
        // Arithmetic evaluates a variable's value as an expression (`x='a[$(rm x)]'; ((x))` runs rm):
        // the subjects do not read it.
        if (strict) return null;
        arithmetic = 1;
      } else if (ch === '(' && arithmetic > 0) arithmetic += 1;
      else if (ch === ')' && arithmetic > 0) arithmetic -= 1;
      if (ch === '$' && script[i + 1] === '[') bracketArithmetic += 1;
      else if (ch === '[' && bracketArithmetic > 0 && script[i - 1] !== '$') bracketArithmetic += 1;
      else if (ch === ']' && bracketArithmetic > 0) bracketArithmetic -= 1;
      if (ch === '$' && script[i + 1] === '{') parameterBraces += 1;
      else if (ch === '{' && parameterBraces > 0 && script[i - 1] !== '$') parameterBraces += 1;
      else if (ch === '}' && parameterBraces > 0) parameterBraces -= 1;
    }
    // A `<<` this reader does not take as a here-document while the shell may, or the reverse:
    // inside `${…}` it is text (the reader would open one), and inside a `$(` or backtick within
    // `"…"` dash and zsh open one (the reader would not). With a line after it, where the next
    // command starts is unclear: unreadable. (The subjects already returned at the `${`/`$(`.)
    if (quote === '"' && (ch === '`' || (ch === '$' && script[i + 1] === '('))) quoteSubstitutes = true;
    if (ch === '<' && script[i + 1] === '<' && lastNewline > i) {
      if (quote === null && parameterBraces > 0) return null;
      if (quote === '"' && quoteSubstitutes) return null;
    }
    // `<<<` is a here-string — one word of input, no delimiter line. Kept as one operator.
    if (quote === null && ch === '<' && script[i + 1] === '<' && script[i + 2] === '<') {
      current += '<<<';
      hereString = true;
      i += 2;
      continue;
    }
    // `((cat <<EOF))` is two subshells in dash (and in bash when the body is not arithmetic), with a
    // here-document whose body is on the following lines. A `<<` inside a bare `((` with any line
    // after it cannot be told apart from a shift. Inside `$((`, arithmetic in every POSIX shell,
    // only a `<<` whose line ends before the `))` is.
    if (quote === null && arithmetic > 0 && ch === '<' && script[i + 1] === '<') {
      const close = script.indexOf('))', i);
      const newline = script.indexOf('\n', i);
      if (newline !== -1 && (bareDoubleParen || close === -1 || newline < close)) return null;
    }
    // bash's `$[ … ]` is arithmetic, but to dash it is literal text, so a `<<` in it opens a
    // here-document there. Like a bare `((`, a `<<` inside `$[` with any line after it is unreadable.
    if (quote === null && bracketArithmetic > 0 && ch === '<' && script[i + 1] === '<' && lastNewline > i) {
      return null;
    }
    if (quote === null && arithmetic === 0 && bracketArithmetic === 0 && ch === '<' && script[i + 1] === '<') {
      const stripTabs = script[i + 2] === '-';
      let at = i + (stripTabs ? 3 : 2);
      while (script[at] === ' ' || script[at] === '\t') at += 1;
      // The delimiter is one shell WORD: quotes and escapes keep blanks and operators in it
      // (`<<'E OF'`, `<<"E;F"`, `<<E\ F`). A quote that does not close on this line is unreadable.
      const word = readWord(script, at);
      if (word === null) return null;
      const raw = word.raw;
      at = word.end;
      const delimiter = dequote(raw);
      if (delimiter.length === 0) return null;
      if (strict && (raw.includes('$') || raw.includes('`'))) return null;
      // bash and dash end a `$'…'` delimiter at different quotes (dash has no ANSI-C quoting).
      if (raw.includes("$'")) return null;
      heredocs.push({ delimiter, stripTabs, quoted: /['"\\]/.test(raw) });
      endWord();
      i = at - 1;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    // A backslash before a newline (outside single quotes) is a line continuation: both vanish,
    // so `r\<newline>m` is `rm` and a `#` right after one can still start a comment.
    if (ch === '\\' && script[i + 1] === '\n') {
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      current += ch + (script[i + 1] as string);
      i += 1;
      continue;
    }
    // Double quotes do NOT stop substitution (Codex P1 on #2583): `"$(…)"`, `"\`…\`"` and `"${…}"`
    // run commands exactly as they would unquoted. Single quotes are literal (POSIX).
    if (strict && substitutesAt(script, i, quote === '"')) return null;
    // ANSI-C quoting (seatbelt only; the subjects returned above): to bash one quoted run whose `\'`
    // does not close it. dash has no ANSI-C quoting and ends the run at the first `'`, so when the
    // run holds an escaped `'` the two shells split the script differently: unreadable.
    if (quote === null && ch === '$' && script[i + 1] === "'") {
      const end = ansiQuoteEnd(script, i);
      if (end === null || script.slice(i + 2, end - 1).includes("'")) return null;
      current += script.slice(i, end);
      i = end - 1;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoteSubstitutes = false;
      current += ch;
      continue;
    }
    // A `#` that starts a word, outside quotes, comments out the rest of the line: an apostrophe
    // in `# don't …` is not a quote. Inside a word (`a#b`) or a quoted string it is an ordinary character.
    if (ch === '#' && current.length === 0) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i += 1;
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
      if (ch === '\n') {
        if ((hereString || fedForward) && commands.slice(lineStart).some(runsTextAsScript)) return null;
        hereString = false;
        if (!pipeOpen) {
          fedForward = false;
          lineStart = commands.length;
        }
      } else {
        // Only a pipe (`|`, bash's `|&`) feeds the next command; `||`, `&&` and `&` only sequence it.
        pipeOpen = ch === '|' ? script[i - 1] !== '|' && script[i + 1] !== '|' : ch === '&' && script[i - 1] === '|';
      }
      continue;
    }
    // Only a space or a tab separates words: a carriage return is an ordinary word character in sh,
    // bash and dash (`ls \r# ; rm` runs `rm`), so it never starts a comment or ends a word.
    if (ch === ' ' || ch === '\t') {
      endWord();
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  endWord();
  if (words.length > 0) commands.push(words);
  if ((heredocs.length > 0 || hereString || fedForward) && commands.slice(lineStart).some(runsTextAsScript)) return null;
  return commands;
}
