/**
 * Windows paths at the daemon's edge. The decision core (`confinePath`,
 * `decideExecution`, the approval matcher, the sensitive-write classifier) is
 * POSIX-only by design: it is pure string logic over `/`-separated absolute
 * paths, tested exhaustively in that shape. Rather than teach every one of
 * those functions a second path grammar, the daemon speaks a single
 * POSIX-shaped dialect inside — the BRIDGE form — and translates at the two
 * places a path crosses the edge:
 *
 *  - IN (native → bridge): the policy's roots, every cwd and path a frame
 *    names, and every `realpath` the probe answers.
 *    `C:\Users\me\proj` ⇄ `/c/Users/me/proj` (drive letter lower-cased —
 *    in a native path AND in one already in bridge form — so `c:\`, `C:\`,
 *    `/C/` and `/c/` are one root).
 *  - OUT (bridge → native): the moment a runner or probe touches the real
 *    filesystem or spawns a process.
 *
 * WHAT IS REFUSED (`null`), because each is a way a Windows path names
 * something other than what its characters suggest — and a confinement check
 * done on the characters would then approve the wrong object:
 *
 *  - UNC and device namespaces (`\\server\share`, `\\.\`, `\\?\UNC\`): not a
 *    drive path, never under a root. (`\\?\C:\…` is unwrapped to `C:\…`.)
 *  - drive-relative `C:foo` and a bare `C:` (relative to a per-drive cwd the
 *    daemon does not control), and current-drive-rooted `\proj` (whichever
 *    drive the daemon happens to run on);
 *  - `:` anywhere past the drive — an NTFS alternate data stream
 *    (`file.txt:hidden`) is a different object than the file;
 *  - a segment ending in `.` or space, which Win32 silently strips
 *    (`.git.` opens `.git` — and would slip past the sensitive-write
 *    classifier);
 *  - reserved device names (`CON`, `NUL`, `COM1`, `LPT1`, …, with or without
 *    an extension), which open a device, not a file;
 *  - the characters Win32 forbids in a name (`<>"|?*`) and control
 *    characters, so nothing reaches the OS that it would reinterpret.
 *
 * `..` segments are KEPT (with backslashes turned into `/`) so the core's own
 * traversal check sees and refuses them; turning `a\..\b` into `a/../b` is
 * exactly what makes that check effective on Windows.
 *
 * Pure: no filesystem, no `process.platform` — callers pass the platform.
 */

/**
 * `path` without its trailing `sep` characters (never reducing it below one
 * character, so `/` stays `/`). A scan, not `/\/+$/`: an end-anchored
 * repeat is retried from every position, which is quadratic on a long run
 * of separators that is not at the end (CodeQL on #3057).
 */
export function trimTrailing(path: string, sep: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === sep) end -= 1;
  return path.slice(0, end);
}

/** How many `ch` characters `text` ends with — the linear form of `/ch*$/`. */
export function countTrailing(text: string, ch: string): number {
  let count = 0;
  while (count < text.length && text[text.length - 1 - count] === ch) count += 1;
  return count;
}

const DRIVE_ABSOLUTE = /^([A-Za-z]):\//;
const BRIDGE_DRIVE = /^\/([A-Za-z])(\/|$)/;
const RESERVED_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[<>"|?*\u0000-\u001f]/;

/** Whether `segment` is safe to hand to Win32 as one path component. `.` and `..` pass (the core refuses `..` itself). */
function isSafeWindowsSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return true;
  if (segment.includes(':')) return false;
  if (FORBIDDEN_CHARS.test(segment)) return false;
  if (segment.endsWith('.') || segment.endsWith(' ')) return false;
  if (RESERVED_DEVICE.test(segment)) return false;
  return true;
}

/**
 * A Windows path (native, bridge-form, or relative; either separator) in
 * bridge form, or `null` when it names something the daemon refuses to
 * reason about (see the module comment).
 */
export function windowsToBridgePath(input: string): string | null {
  if (input.length === 0 || input.includes('\0')) return null;
  // `\c\proj` is rooted on the CURRENT drive (`D:\c\proj` when the daemon
  // runs on D:), not drive C: — converting it would make it the bridge path
  // `/c/proj`. Refused; `\\…` (UNC / namespaces) is handled below and
  // `/c/proj` (forward slashes) is bridge form (CodeRabbit on #3057).
  if (input.startsWith('\\') && !input.startsWith('\\\\')) return null;
  let path = input.replace(/\\/g, '/');

  // Win32 namespaces: only `\\?\C:\…` (a long-path spelling of a drive path) is accepted.
  if (path.startsWith('//?/') || path.startsWith('//./')) {
    const rest = path.slice(4);
    if (!DRIVE_ABSOLUTE.test(rest)) return null;
    path = rest;
  }
  if (path.startsWith('//')) return null; // UNC

  let prefix = '';
  let body = path;
  const drive = DRIVE_ABSOLUTE.exec(path);
  if (drive !== null) {
    prefix = `/${(drive[1] as string).toLowerCase()}`;
    body = path.slice(2) || '/';
  } else if (/^[A-Za-z]:/.test(path)) {
    return null; // drive-relative `C:foo`
  } else {
    // Already bridge form: the drive letter is canonicalized too, so `/C/x`
    // and `/c/x` are one path to every check after this (Codex P2 on #3057:
    // an upper-case `/C/` root slipped past the whole-drive refusal).
    const bridgeDrive = BRIDGE_DRIVE.exec(path);
    if (bridgeDrive !== null) {
      prefix = `/${(bridgeDrive[1] as string).toLowerCase()}`;
      body = path.slice(2) || '/';
    }
  }
  if (!body.split('/').every(isSafeWindowsSegment)) return null;
  return `${prefix}${body}`;
}

/**
 * A bridge-form path as Win32 needs it. Absolute paths must be drive paths
 * (`/c/...`); any other absolute path has no Windows meaning and is `null`.
 * Relative paths keep their shape with `\` separators.
 */
export function bridgeToWindowsPath(bridge: string): string | null {
  if (bridge.includes('\0')) return null;
  if (bridge.startsWith('/')) {
    const drive = BRIDGE_DRIVE.exec(bridge);
    if (drive === null) return null;
    const rest = bridge.slice(2);
    if (!rest.split('/').every(isSafeWindowsSegment)) return null;
    return `${(drive[1] as string).toUpperCase()}:${(rest || '/').replace(/\//g, '\\')}`;
  }
  if (!bridge.split('/').every(isSafeWindowsSegment)) return null;
  return bridge.replace(/\//g, '\\');
}

/** Error raised where a bridge path has no native meaning; the probe and runners treat it as the fail-closed answer. */
export class UntranslatablePathError extends Error {
  readonly code = 'EUNTRANSLATABLE';
  constructor(path: string) {
    super(`path has no meaning on this platform: ${path}`);
    this.name = 'UntranslatablePathError';
  }
}

/** A path translator for one platform: identity on POSIX, the bridge mapping on Windows. */
export interface PlatformPaths {
  /** Native (or wire) → bridge; `null` = refused. */
  toBridge(path: string): string | null;
  /** Bridge → native; throws `UntranslatablePathError` when there is none. */
  toNative(path: string): string;
}

const POSIX_PATHS: PlatformPaths = {
  toBridge: (path) => path,
  toNative: (path) => path,
};

const WINDOWS_PATHS: PlatformPaths = {
  toBridge: windowsToBridgePath,
  toNative: (path) => {
    const native = bridgeToWindowsPath(path);
    if (native === null) throw new UntranslatablePathError(path);
    return native;
  },
};

export function platformPaths(platform: NodeJS.Platform | string): PlatformPaths {
  return platform === 'win32' ? WINDOWS_PATHS : POSIX_PATHS;
}
