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

/** Does a command on a here-document's line run text as a script — a shell, `eval` or `source`, anywhere among its words (`sudo bash`)? */
function runsHeredocAsScript(words: readonly string[]): boolean {
  return words.some((word) => {
    const name = commandWord(dequote(word));
    return SEATBELT_SHELLS.has(name) || POWERSHELL.has(name) || CMD.has(name) || name === 'source' || name === '.' || name === 'eval';
  });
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
  /** Here-documents opened on the current line, read once it ends: their bodies are data, not commands. */
  let heredocs: { readonly delimiter: string; readonly stripTabs: boolean }[] = [];
  /** Where the commands of the current line start: a here-document is fed to whatever its line runs. */
  let lineStart = 0;
  /** Parentheses open since an arithmetic `((` / `$((` (0 outside one): a `<<` inside it is a shift, not a here-document. A subshell `(` or `$(` does not count. */
  let arithmetic = 0;
  /** The open arithmetic began with a bare `((` (not `$((`): in dash that is two subshells. */
  let bareDoubleParen = false;
  /** A here-string (`<<<`) on the current line: fed to a shell, it is a script this does not follow. */
  let hereString = false;
  const endWord = (): void => {
    if (current.length > 0) words.push(current);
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
      // A here-document fed to a shell (`bash <<EOF`, `cat <<EOF | sh`) IS a script, which this
      // reader does not follow: the script is unreadable, and asks.
      if (commands.slice(lineStart).some(runsHeredocAsScript)) return null;
      hereString = false;
      let at = i + 1;
      for (const { delimiter, stripTabs } of heredocs) {
        let closed = false;
        for (;;) {
          if (at >= script.length) break;
          const end = script.indexOf('\n', at);
          const line = script.slice(at, end === -1 ? script.length : end);
          at = end === -1 ? script.length : end + 1;
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
            closed = true;
            break;
          }
        }
        // A delimiter line that never comes: what was skipped may not be a body at all, so the script is unreadable (asks).
        if (!closed) return null;
      }
      heredocs = [];
      lineStart = commands.length;
      i = at - 1;
      continue;
    }
    if (quote === null) {
      if (ch === '(' && arithmetic === 0 && script[i + 1] === '(') {
        bareDoubleParen = script[i - 1] !== '$';
        arithmetic = 1;
      } else if (ch === '(' && arithmetic > 0) arithmetic += 1;
      else if (ch === ')' && arithmetic > 0) arithmetic -= 1;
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
    // after it cannot be told apart from a shift, so the script is unreadable (asks). Inside `$((`,
    // arithmetic in every POSIX shell, only a `<<` whose line ends before the `))` is.
    if (quote === null && arithmetic > 0 && ch === '<' && script[i + 1] === '<') {
      const close = script.indexOf('))', i);
      const newline = script.indexOf('\n', i);
      if (newline !== -1 && (bareDoubleParen || close === -1 || newline < close)) return null;
    }
    if (quote === null && arithmetic === 0 && ch === '<' && script[i + 1] === '<') {
      const stripTabs = script[i + 2] === '-';
      let at = i + (stripTabs ? 3 : 2);
      while (script[at] === ' ' || script[at] === '\t') at += 1;
      let raw = '';
      while (at < script.length && !/[\s;|&<>()]/.test(script[at] as string)) {
        raw += script[at];
        at += 1;
      }
      const delimiter = dequote(raw);
      if (delimiter.length === 0) return null;
      heredocs.push({ delimiter, stripTabs });
      endWord();
      i = at - 1;
      continue;
    }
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
        if (hereString && commands.slice(lineStart).some(runsHeredocAsScript)) return null;
        hereString = false;
        lineStart = commands.length;
      }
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
  if ((heredocs.length > 0 || hereString) && commands.slice(lineStart).some(runsHeredocAsScript)) return null;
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
    if (word === '--') {
      // `--` ends the options; `timeout -- 5s rm …` still takes its DURATION next.
      index += 1;
      break;
    }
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
      if (word === '-u' || word === '-C') index += 1;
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
  let wrapped = false;
  for (;;) {
    const word = words[index];
    if (word === undefined) break;
    const name = commandWord(word);
    if (!WRAPPERS.has(name)) break;
    wrapped = true;
    if (name === 'env') {
      // `env -S 'rm -rf' ~` / `--split-string`: env splits the string into words and runs them with the
      // operands after its options appended — that whole argv is the command.
      const split = envSplitString(words, index + 1);
      if (split !== null) {
        const splitWords = scriptCommands(split);
        if (splitWords === null) return 'unreadable_script';
        const operands = words.slice(skipAssignments(words, skipWrapperOptions('env', words, index + 1)));
        const reason = commandReason([...splitWords.flat().map((word) => dequote(word)), ...operands], cwd, deps, depth + 1) ?? scriptReason(split, cwd, deps, depth + 1);
        if (reason !== null) return reason;
      }
    }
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
    if (at === -1) return null;
    // One word after `/c` is the whole line cmd.exe reads. Several are argv words joined back into
    // that line, a word with a blank quoted so it stays one target (`C:\Users\Jane Doe`).
    const line = rest.slice(at + 1);
    return cmdReason(line.length === 1 ? (line[0] as string) : line.map((arg) => (/\s/.test(arg) && !arg.includes('"') ? `"${arg}"` : arg)).join(' '), deps);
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
  const deleterAt = locate((word) => POSIX_DELETERS.has(commandWord(word)));
  if (deleterAt === -1) {
    // Two other ways a sentence empties a folder. `find <folder> -delete` deletes the folder's
    // whole tree, and `rsync --delete <empty folder> <folder>` empties the destination.
    const findAt = locate((word) => commandWord(word) === 'find');
    if (findAt !== -1) return findDeleteReason(words.slice(findAt + 1), cwd, deps);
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
