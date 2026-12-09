/**
 * Path and string helpers the env-bridge core shares — one leaf, imported by
 * the seatbelt, the approval subjects, the policy warnings and (through
 * `lib-core.ts`) the CLI daemon. Pure, no imports.
 *
 * Every trim here is a backwards walk, never a `[…]+$` regex: an end-anchored
 * repeat is polynomial on a long run of the character that is not at the end
 * (CodeQL js/polynomial-redos on #2583 and #3057), and the input is
 * agent-supplied.
 */

/** `value` without any trailing character that is in `chars`. Trims all the way: `trimTrailing('/', '/')` is `''`. */
export function trimTrailing(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1] as string)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * `path` without its trailing `sep` characters, never reducing it below one
 * character — so the root `/` stays `/`. A directory's identity: `/home/u/` and
 * `/home/u` are the same folder.
 */
export function trimTrailingSeparators(path: string, sep: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === sep) end -= 1;
  return path.slice(0, end);
}

/** The last component of a path, POSIX or Windows (`C:\Windows\System32\cmd.exe` is `cmd.exe`). */
export function basename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index === -1 ? path : path.slice(index + 1);
}
