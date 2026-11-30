/**
 * Command path resolution for the exec runner — lifted from
 * `apps/desktop/src/main/command-resolver.ts` (the packaged-app problem: a
 * daemon started from a launcher or a service has a minimal PATH, so `node`,
 * `npx`, `git` must be found in the places they usually live) with one
 * deliberate change: the desktop version shells out to `which`, and this
 * daemon may call `child_process` in exactly ONE file (`exec-runner.ts`). So
 * this is a pure PATH walk over an injected filesystem view. Nothing here
 * runs anything.
 *
 * Resolution is bare-name-or-absolute only. A relative path with a separator
 * (`./run.sh`) is refused (`null`): the runner must never combine an
 * agent-supplied relative path with a cwd itself — if the agent wants a
 * script in the repo, it names it absolutely (and the path still has to
 * confine).
 *
 * WINDOWS. Env names are case-insensitive there (`Path`, not `PATH`, is the
 * usual spelling), the search dirs are the Windows install locations, and a
 * bare name is tried ONLY with the PATHEXT extensions — never bare: npm puts
 * an extensionless POSIX shell script (`npx`) beside `npx.cmd`, and spawning
 * that fails. A name that already carries a PATHEXT extension (`git.exe`) is
 * tried as given. Candidates are joined with `\`. An absolute command in
 * bridge form (`/c/tools/x.exe`, `platform-paths.ts`) is returned native.
 */
import { bridgeToWindowsPath, windowsToBridgePath } from './platform-paths.js';

export interface CommandResolverDeps {
  readonly platform: NodeJS.Platform | string;
  /** Reads PATH and (on Windows) PATHEXT. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isExecutableFile: (path: string) => boolean;
  readonly isDirectory: (path: string) => boolean;
  /** Entry names of a directory; may throw (treated as empty). */
  readonly listDir: (path: string) => readonly string[];
}

const isWindows = (deps: CommandResolverDeps): boolean => deps.platform === 'win32';

/** An env var by name — case-insensitively on Windows, where `Path` and `PATH` are one variable. */
function envValue(deps: CommandResolverDeps, name: string): string | undefined {
  const exact = deps.env[name];
  if (exact !== undefined || !isWindows(deps)) return exact;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(deps.env)) if (key.toUpperCase() === upper && value !== undefined) return value;
  return undefined;
}

/**
 * What a Windows daemon says when an agent's `sh -c …` (how the agent's bash
 * tool runs every command) has no shell to run in. Git for Windows is the
 * prerequisite: it ships `sh.exe` and `bash.exe` in `Git\bin`.
 */
export const NO_POSIX_SHELL_MESSAGE =
  'No POSIX shell found: install Git for Windows (https://git-scm.com/download/win), which provides sh.exe and bash.exe. Agents run their shell commands through sh, so until it is installed they fail on this computer.';

/** `sh` / `bash` by any Windows spelling of the bare name (`SH`, `bash.exe`). */
export function isPosixShellName(command: string): boolean {
  return /^(sh|bash)(\.exe)?$/i.test(command);
}

/** The parent directory of a Windows path (`C:\a\b` → `C:\a`), or `null` at a root. */
function windowsParent(dir: string): string | null {
  let end = dir.length;
  while (end > 0 && (dir[end - 1] === '\\' || dir[end - 1] === '/')) end -= 1;
  const cut = Math.max(dir.lastIndexOf('\\', end - 1), dir.lastIndexOf('/', end - 1));
  return cut <= 2 ? null : dir.slice(0, cut);
}

/**
 * Git for Windows install roots, from the DAEMON's environment only (the
 * resolver never sees a request's env): the standard locations —
 * `%ProgramFiles%\Git`, `%ProgramFiles(x86)%\Git`,
 * `%LOCALAPPDATA%\Programs\Git` (a per-user install) — then the root of any
 * `…\Git\cmd` directory on PATH that holds `git.exe`, because Git's default
 * PATH option exposes only `cmd` (Codex P1 on #3057). Only roots with a
 * `bin` directory count.
 */
export function gitForWindowsRoots(deps: CommandResolverDeps): string[] {
  const candidates: string[] = [];
  for (const base of [envValue(deps, 'ProgramFiles'), envValue(deps, 'ProgramFiles(x86)'), envValue(deps, 'ProgramW6432')]) if (base) candidates.push(`${base}\\Git`);
  const localAppData = envValue(deps, 'LOCALAPPDATA');
  if (localAppData) candidates.push(`${localAppData}\\Programs\\Git`);
  for (const dir of (envValue(deps, 'PATH') ?? '').split(';')) {
    const trimmed = dir.trim();
    if (!/[\\/]cmd[\\/]?$/i.test(trimmed)) continue;
    try {
      if (!deps.isExecutableFile(`${trimmed.replace(/[\\/]$/, '')}\\git.exe`)) continue;
    } catch {
      continue;
    }
    const root = windowsParent(trimmed);
    if (root !== null) candidates.push(root);
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const root of candidates) {
    const key = root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (deps.isDirectory(`${root}\\bin`)) roots.push(root);
    } catch {
      // unreadable: not an install we can use
    }
  }
  return roots;
}

/** Git's shell directories for every install root: `bin` (sh.exe, bash.exe — wrappers that set up Git's environment) then `usr\bin` (the Unix tools). */
export function gitShellDirs(deps: CommandResolverDeps): string[] {
  return gitForWindowsRoots(deps).flatMap((root) => [`${root}\\bin`, `${root}\\usr\\bin`]);
}

/** Well-known install locations checked BEFORE the inherited PATH, in this order. */
function commonDirs(deps: CommandResolverDeps): readonly string[] {
  if (isWindows(deps)) {
    const programFiles = envValue(deps, 'ProgramFiles') ?? 'C:\\Program Files';
    const appData = envValue(deps, 'APPDATA');
    const nvmSymlink = envValue(deps, 'NVM_SYMLINK'); // nvm-windows' active version
    return [
      `${programFiles}\\nodejs`,
      ...(nvmSymlink ? [nvmSymlink] : []),
      ...(appData ? [`${appData}\\npm`] : []),
      `${programFiles}\\Git\\cmd`,
    ];
  }
  const home = deps.env.HOME;
  return [
    '/usr/local/bin',
    '/usr/bin',
    '/opt/homebrew/bin', // Apple Silicon Homebrew
    '/home/linuxbrew/.linuxbrew/bin', // Linux Homebrew
    ...(home ? [`${home}/.nvm/versions/node`, `${home}/.fnm/node-versions`] : []),
  ];
}

const isVersionManagerRoot = (dir: string): boolean => dir.includes('.nvm/versions/node') || dir.includes('.fnm/node-versions');

/** `~/.nvm/versions/node/<v>/bin` and `~/.fnm/node-versions/<v>/installation/bin` for every installed version. */
function expandVersionManagerDirs(base: string, deps: CommandResolverDeps): string[] {
  let entries: readonly string[];
  try {
    if (!deps.isDirectory(base)) return [];
    entries = deps.listDir(base);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    for (const candidate of [`${base}/${entry}/bin`, `${base}/${entry}/installation/bin`]) {
      try {
        if (deps.isDirectory(candidate)) {
          out.push(candidate);
          break;
        }
      } catch {
        // unreadable candidate: skip it
      }
    }
  }
  return out;
}

/** The directories a bare command is searched in: well-known dirs (version managers expanded), then the inherited PATH. */
export function enhancedPathDirs(deps: CommandResolverDeps): readonly string[] {
  const separator = isWindows(deps) ? ';' : ':';
  const expanded: string[] = [];
  for (const dir of commonDirs(deps)) {
    if (isVersionManagerRoot(dir)) expanded.push(...expandVersionManagerDirs(dir, deps));
    else expanded.push(dir);
  }
  const inherited = (envValue(deps, 'PATH') ?? '').split(separator).filter((entry) => entry.length > 0);
  // Windows: Git's shell dirs go LAST, so its Unix `find`/`sort` never shadow Windows' own for a bare command.
  return [...new Set([...expanded, ...inherited, ...(isWindows(deps) ? gitShellDirs(deps) : [])])];
}

/** The PATH string the child is given: the enhanced dirs joined with the platform separator. */
export function enhancedPath(deps: CommandResolverDeps): string {
  return enhancedPathDirs(deps).join(deps.platform === 'win32' ? ';' : ':');
}

/**
 * @returns the absolute path to run, or `null` when the command cannot be
 * resolved to an executable file (the runner reports 127, never guesses).
 */
export function resolveCommand(command: string, deps: CommandResolverDeps): string | null {
  if (isWindows(deps)) {
    // A spelling Win32 rewrites before running it — a trailing `.` or space
    // (`cmd.exe.` runs cmd.exe), a stream (`cmd.exe::$DATA`), a device name —
    // would otherwise reach the approval matcher as a name that is not the
    // program that runs. Refused, by the same segment rules as every path
    // (Codex P1 on #3057).
    if (windowsToBridgePath(command) === null) return null;
    if (/^[A-Za-z]:[\\/]/.test(command)) return command;
    if (command.startsWith('/')) return bridgeToWindowsPath(command);
  } else if (command.startsWith('/')) {
    return command;
  }
  if (command.includes('/') || command.includes('\\')) return null;
  // Windows `sh` / `bash` mean Git for Windows' shells, whatever else PATH
  // holds (System32's bash.exe is the WSL launcher, a different system).
  if (isWindows(deps) && isPosixShellName(command)) {
    const exe = `${command.replace(/\.exe$/i, '').toLowerCase()}.exe`;
    for (const root of gitForWindowsRoots(deps)) {
      const candidate = `${root}\\bin\\${exe}`;
      try {
        if (deps.isExecutableFile(candidate)) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  const suffixes = isWindows(deps) ? windowsSuffixes(command, deps) : [''];
  const join = isWindows(deps) ? '\\' : '/';
  for (const dir of enhancedPathDirs(deps)) {
    for (const suffix of suffixes) {
      const candidate = `${dir.endsWith(join) ? dir.slice(0, -1) : dir}${join}${command}${suffix}`;
      try {
        if (deps.isExecutableFile(candidate)) return candidate;
      } catch {
        // unreadable dir: keep looking
      }
    }
  }
  return null;
}

/** The PATHEXT extensions, dotted and upper-cased; a sensible default set when PATHEXT is unset. */
export function windowsExecutableExtensions(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = envValue({ platform: 'win32', env, isExecutableFile: () => false, isDirectory: () => false, listDir: () => [] }, 'PATHEXT') ?? '';
  const fromEnv = raw.split(';').map((ext) => ext.trim()).filter((ext) => ext.length > 0 && ext !== '.');
  const exts = fromEnv.length > 0 ? fromEnv : ['.COM', '.EXE', '.BAT', '.CMD'];
  return [...new Set(exts.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`).toUpperCase()))];
}

/**
 * The suffixes a Windows command is tried with: as given when it already
 * ends in a PATHEXT extension (`git.exe`), otherwise each PATHEXT extension
 * and NEVER the bare name (see the module comment). The filesystem is
 * case-insensitive, so one spelling per extension is enough.
 */
function windowsSuffixes(command: string, deps: CommandResolverDeps): string[] {
  const exts = windowsExecutableExtensions(deps.env);
  const upper = command.toUpperCase();
  if (exts.some((ext) => upper.endsWith(ext))) return [''];
  return exts.map((ext) => ext.toLowerCase());
}

/**
 * Programs that run whatever script they are handed — so approving one is
 * approving every script it will ever be given. The approval matcher in the
 * core recognises the POSIX shells by bare name (`sh`, `bash`, …) and keys a
 * `sh -c` on the commands inside it; it cannot recognise `cmd.exe`,
 * `powershell.exe`, `pwsh.exe`, the script hosts, or a shell named with an
 * extension or a Windows path (`C:\Program Files\Git\bin\bash.exe`).
 */
const WINDOWS_SCRIPT_HOSTS = new Set(['cmd', 'powershell', 'powershell_ise', 'pwsh', 'wsl', 'wscript', 'cscript', 'mshta', 'rundll32', 'sh', 'bash', 'zsh', 'dash', 'ksh']);

/**
 * Windows: whether `program` (a name or a resolved path, either separator,
 * any case, with or without an extension) is a shell or script host. The
 * daemon then gives it NO durable-approval subject, so every such request
 * is asked about — never covered by an earlier "always allow".
 */
export function isWindowsScriptHost(program: string): boolean {
  return WINDOWS_SCRIPT_HOSTS.has(canonicalProgramStem(program));
}

/**
 * The name Win32 actually launches, reduced to its stem: the last segment,
 * any `:stream` suffix dropped, trailing dots and spaces stripped (as Win32
 * strips them), lower-cased, and a program extension removed.
 * `C:\Windows\System32\CMD.EXE. ` and `cmd.exe::$DATA` are both `cmd`.
 */
function canonicalProgramStem(program: string): string {
  let base = program.slice(Math.max(program.lastIndexOf('/'), program.lastIndexOf('\\')) + 1);
  const stream = base.indexOf(':');
  if (stream !== -1) base = base.slice(0, stream);
  let end = base.length;
  while (end > 0 && (base[end - 1] === '.' || base[end - 1] === ' ')) end -= 1;
  return base.slice(0, end).toLowerCase().replace(/\.(exe|com|bat|cmd)$/, '');
}

/**
 * Windows: the durable-approval subject for a resolved program, or `null`
 * for none (asked every time). The program is first resolved to its REAL
 * long name — an 8.3 alias (`POWERS~1.EXE`) or a link names a script host no
 * string rule could recognise — and a script host, or a program whose real
 * name cannot be read, gets no subject. Otherwise the real path IS the
 * subject, so every spelling of one program is one approval.
 */
export function windowsApprovalArgv0(resolved: string | null, realpath: (path: string) => string): string | null {
  if (resolved === null) return null;
  let real: string;
  try {
    real = realpath(resolved);
  } catch {
    return null;
  }
  return isWindowsScriptHost(resolved) || isWindowsScriptHost(real) ? null : real;
}
