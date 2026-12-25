import { isSecretFilePath } from '@pagespace/lib/services/sandbox/secret-file';

/** `"a/dir/x"`, `a/x` and `x` all name x. */
const barePath = (path: string): string => path.replace(/^"|"$/g, '').replace(/^[ab]\//, '').trim();

/** The paths a file's header lines name: `diff --git a/x b/y`, `--- a/x`, `+++ b/y`, `rename to y`. */
function pathsIn(line: string): string[] {
  const both = /^diff --git (.+)$/.exec(line)?.[1];
  // A path may hold spaces, so try every place where the second one could start.
  if (both !== undefined) return both.split(/ (?="?b\/)/).map(barePath);
  const one = /^(?:diff --(?:cc|combined)|---|\+\+\+|rename from|rename to|copy from|copy to) (.+)$/.exec(line)?.[1];
  return one === undefined || one === '/dev/null' ? [] : [barePath(one)];
}

const count = (lines: number): string => `${lines} ${lines === 1 ? 'line' : 'lines'}`;

/**
 * A patch with the changes to secret files reduced to how much changed, the
 * rule their own cards follow. Everything else stays as it was.
 */
export function hideSecretFilesInPatch(patch: string): string {
  const out: string[] = [];
  let secret = false;
  let inHunk = false;
  let added = 0;
  let removed = 0;
  const closeFile = () => {
    if (secret && inHunk) out.push(`Secrets hidden: ${count(added)} added, ${count(removed)} removed`);
    secret = false;
    inHunk = false;
    added = 0;
    removed = 0;
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --')) closeFile();
    if (!inHunk && pathsIn(line).some(isSecretFilePath)) secret = true;
    if (line.startsWith('@@')) inHunk = true;
    if (!secret || !inHunk) {
      out.push(line);
      continue;
    }
    // Inside a hunk each line starts with one of these; anything else is what follows the patch, as in `git log -p`.
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
    else if (line !== '' && !/^[ @\\]/.test(line)) {
      closeFile();
      out.push(line);
    }
  }
  closeFile();
  return out.join('\n');
}

/** Whether a call asked for a secret file's own text: `git blame .env`, `git show HEAD:.env`. */
export function asksForSecretFile(toolName: string, input: Record<string, unknown> | null): boolean {
  if (toolName !== 'git_blame' && toolName !== 'git_show') return false;
  const named = [input?.path, typeof input?.ref === 'string' && input.ref.includes(':') ? input.ref.slice(input.ref.indexOf(':') + 1) : undefined];
  return named.some((path) => typeof path === 'string' && isSecretFilePath(path));
}
