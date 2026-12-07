/**
 * GA wave 2, leaf 2 — the pure approval matcher. An approval is keyed on
 * `(envId, userId, op, subject)`: the resolved program for `exec`, a policy
 * root for file operations — never a session. The matcher has no I/O: the
 * program resolver and the clock are injected.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVAL_SCOPES, DEFAULT_APPROVAL_SCOPE, TERMINAL_APPROVAL_SCOPES, THIRTY_DAYS_MS, approvalExpiry, isDurableScope, type DurableApproval } from '../approval-scopes';
import { approvalSubjects, exactCommandSubject, isIndirectCommand, shellCommandWords, type ApprovalMatchDeps } from '../approval-subjects';
import { approvalCoverage, matchApproval } from '../decide-approval';
import { parseApprovalsFile } from '../approvals-file';
import { CMD_SHELLS, NESTED_SHELLS, UNREAD_SHELLS, POWERSHELL_SHELLS, SEATBELT_SHELLS } from '../shell-reader';
import { trimTrailing } from '../path-text';
import { createHash } from 'node:crypto';
import type { Grant } from '../grant';
import type { NormalizedRequest } from '../decide-execution';

const ROOT = '/home/u/proj';
const OTHER_ROOT = '/srv/data';
const NOW = 1_800_000_000_000;

const BIN: Record<string, string> = {
  git: '/usr/bin/git', ls: '/bin/ls', rm: '/bin/rm', node: '/usr/local/bin/node', sh: '/bin/sh', bash: '/bin/bash', find: '/usr/bin/find',
  // Wrappers and runners resolve like any program on a real machine — the subject must still never be THEM.
  env: '/usr/bin/env', nohup: '/usr/bin/nohup', nice: '/usr/bin/nice', timeout: '/usr/bin/timeout', time: '/usr/bin/time', sudo: '/usr/bin/sudo', doas: '/usr/bin/doas', xargs: '/usr/bin/xargs',
};
/** Like the daemon's resolver, an absolute path resolves to itself. */
const deps: ApprovalMatchDeps = { resolveArgv0: (name) => (name.startsWith('/') ? name : BIN[name] ?? null), roots: [ROOT, OTHER_ROOT] };
/** The command hash a daemon injects (LEN-4); the same SHA-256 the daemon uses for `argsHash`. */
const hashCommand = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const withHash: ApprovalMatchDeps = { ...deps, hashCommand };

const grant: Grant = { grantId: 'g1', envId: 'env1', principal: { userId: 'user_1', sessionId: 's1', conversationId: 'c1' }, op: 'exec', argsHash: 'h', iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n1' };

const exec = (cmd: string, args: readonly string[] = []): NormalizedRequest => ({ op: 'exec', cmd, args, cwd: ROOT, paths: [], env: {}, timeoutMs: 1000, maxBytes: 1024, clamped: false });
const shell = (script: string): NormalizedRequest => exec('sh', ['-c', script]);
const fsRead = (...paths: string[]): NormalizedRequest => ({ op: 'fs_read', cwd: ROOT, paths, env: {}, timeoutMs: 1000, maxBytes: 1024, clamped: false });

function approval(over: Partial<DurableApproval> = {}): DurableApproval {
  return { approvalId: 'a1', envId: 'env1', userId: 'user_1', op: 'exec', subject: 'exec:/usr/bin/git', scope: '30d', createdAt: NOW - 1000, expiresAt: NOW + THIRTY_DAYS_MS, ...over };
}

describe('approvalSubjects — what an approval is keyed on', () => {
  it('given an exec whose command is a program, should key on the RESOLVED program path (an approval of `git status` covers `git …`)', () => {
    expect(approvalSubjects(exec('git', ['status']), deps)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('git', ['push', '--force']), deps)).toEqual(['exec:/usr/bin/git']);
  });

  it('given an exec that cannot be resolved to a program, should yield null — never a subject a later request could ride', () => {
    expect(approvalSubjects(exec('nosuchtool'), deps)).toBeNull();
  });

  it('given `sh -c <script>` (what the bash tool always sends), should key on EVERY program the script names, never on the shell itself', () => {
    expect(approvalSubjects(shell('git status'), deps)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('git status && ls -la | rm -rf x'), deps)).toEqual(['exec:/usr/bin/git', 'exec:/bin/ls', 'exec:/bin/rm']);
    expect(approvalSubjects(shell('cd src; git log'), deps)).toEqual(['builtin:cd', 'exec:/usr/bin/git']);
  });

  it('given a script the lexer cannot attribute to programs (substitution, eval, a nested shell, find -exec), should yield null so it is asked about every time', () => {
    for (const script of ['git $(rm -rf x)', '`rm -rf x`', 'eval "rm -rf x"', 'sh -c "rm -rf x"', 'bash -lc "rm x"', 'exec rm x', 'source ./x.sh', '. ./x.sh', 'find . -exec rm {} \\;', 'xargs rm', 'sudo rm x', '"$CMD" x', '$X', 'case $x in a) rm x;; esac']) {
      expect(approvalSubjects(shell(script), deps), script).toBeNull();
    }
  });

  it('Codex P1 on #2583: substitution INSIDE double quotes is still substitution — `echo "$(rm x)"`, a backtick, or `${…}` in double quotes ⇒ null (ask); single quotes stay literal', () => {
    for (const script of ['echo "$(rm -rf x)"', 'echo "`rm x`"', 'echo "${HOME}"', 'echo "a ${x:-$(rm x)} b"', 'git log "--format=$(rm x)"']) {
      expect(approvalSubjects(shell(script), deps), script).toBeNull();
    }
    expect(approvalSubjects(shell("echo '$(rm x)'"), deps)).toEqual(['builtin:echo']);
    expect(approvalSubjects(shell("echo '`rm x`' '${HOME}'"), deps)).toEqual(['builtin:echo']);
    expect(shellCommandWords('echo "$(rm x)"')).toBeNull();
    expect(shellCommandWords("echo '$(rm x)'")).toEqual(['echo']);
  });

  it('given a script with env assignments, wrappers and control keywords, should still find the programs', () => {
    expect(approvalSubjects(shell('CI=1 FOO=bar git status'), deps)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('if git diff --quiet; then ls; else rm x; fi'), deps)).toEqual(['exec:/usr/bin/git', 'exec:/bin/ls', 'exec:/bin/rm']);
    expect(approvalSubjects(shell('for f in a b; do ls $f; done'), deps)).toEqual(['exec:/bin/ls']);
    expect(approvalSubjects(shell('env FOO=1 git status'), deps)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('! git diff --quiet'), deps)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('(cd x && ls) > out.txt 2>&1'), deps)).toEqual(['builtin:cd', 'exec:/bin/ls']);
    expect(approvalSubjects(shell('echo "a; rm x" | ls'), deps)).toEqual(['builtin:echo', 'exec:/bin/ls']);
  });

  it('given a file op, should key on the policy ROOT each path resolves inside (one subject per root touched)', () => {
    expect(approvalSubjects(fsRead(`${ROOT}/a.txt`, `${ROOT}/b/c.txt`), deps)).toEqual([`root:${ROOT}`]);
    expect(approvalSubjects(fsRead(`${ROOT}/a.txt`, `${OTHER_ROOT}/x`), deps)).toEqual([`root:${ROOT}`, `root:${OTHER_ROOT}`]);
  });

  it('given a file op path outside every root (cannot happen after confinePath, pinned anyway), should yield null', () => {
    expect(approvalSubjects(fsRead('/etc/passwd'), deps)).toBeNull();
    // A sibling directory that merely shares the root as a string prefix is NOT inside it.
    expect(approvalSubjects(fsRead(`${ROOT}-other/x`), deps)).toBeNull();
  });

  it('given a pty_open, should yield null (no durable approval for a PTY)', () => {
    expect(approvalSubjects({ ...exec('bash'), op: 'pty_open' }, deps)).toBeNull();
  });
});

describe('shellCommandWords — the conservative lexer behind exec subjects', () => {
  it('should split on ; && || | & and newlines, outside quotes only', () => {
    expect(shellCommandWords('a; b && c || d | e & f\ng')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(shellCommandWords('a "x; y" \'p && q\'')).toEqual(['a']);
  });
  it('should return null for anything it cannot attribute to a program name', () => {
    expect(shellCommandWords('')).toBeNull();
    expect(shellCommandWords('   ')).toBeNull();
    expect(shellCommandWords('a $(b)')).toBeNull();
    expect(shellCommandWords('${CMD}')).toBeNull();
    expect(shellCommandWords("'quoted' x")).toBeNull();
    expect(shellCommandWords('a <(b)')).toBeNull();
  });
});

describe('matchApproval — covered | ask | expired, keyed (envId, userId, op, subject), never the session', () => {
  it('given a live approval for the subject, should be covered — from ANY session or conversation', () => {
    expect(matchApproval([approval()], grant, exec('git', ['status']), NOW, deps)).toBe('covered');
    expect(matchApproval([approval()], { ...grant, principal: { userId: 'user_1', sessionId: 'another', conversationId: 'new-chat' } }, exec('git', ['push']), NOW, deps)).toBe('covered');
  });

  it('given an approval of git, should NOT cover rm (subject differs) — ask', () => {
    expect(matchApproval([approval()], grant, exec('rm', ['-rf', 'x']), NOW, deps)).toBe('ask');
    expect(matchApproval([approval()], grant, shell('git status && rm -rf x'), NOW, deps)).toBe('ask');
  });

  it('given approvals for every program a script names, should cover the script', () => {
    const both = [approval(), approval({ approvalId: 'a2', subject: 'exec:/bin/rm' })];
    expect(matchApproval(both, grant, shell('git status && rm -rf x'), NOW, deps)).toBe('covered');
  });

  it('given a different env, user or op, should ask — the key is all four parts', () => {
    expect(matchApproval([approval({ envId: 'env2' })], grant, exec('git'), NOW, deps)).toBe('ask');
    expect(matchApproval([approval({ userId: 'user_2' })], grant, exec('git'), NOW, deps)).toBe('ask');
    expect(matchApproval([approval({ op: 'fs_read' })], grant, exec('git'), NOW, deps)).toBe('ask');
  });

  it('given a grant whose op differs from the request op, should ask (the approval is for the grant\'s op)', () => {
    expect(matchApproval([approval()], { ...grant, op: 'fs_read' }, exec('git'), NOW, deps)).toBe('ask');
  });

  it('given only an expired approval for the subject, should report expired (the daemon prunes it and asks)', () => {
    expect(matchApproval([approval({ expiresAt: NOW - 1 })], grant, exec('git'), NOW, deps)).toBe('expired');
    expect(matchApproval([approval({ expiresAt: NOW })], grant, exec('git'), NOW, deps)).toBe('expired');
  });

  it('given an expired and a live approval for the same subject, should be covered', () => {
    expect(matchApproval([approval({ expiresAt: NOW - 1 }), approval({ approvalId: 'a2' })], grant, exec('git'), NOW, deps)).toBe('covered');
  });

  it('given an until_revoked approval (no expiry), should be covered at any time', () => {
    expect(matchApproval([approval({ scope: 'until_revoked', expiresAt: null })], grant, exec('git'), NOW + 10 * THIRTY_DAYS_MS, deps)).toBe('covered');
  });

  it('given a request whose subjects are unresolvable, should ask even when approvals exist for everything', () => {
    expect(matchApproval([approval(), approval({ approvalId: 'a2', subject: 'exec:/bin/rm' })], grant, shell('git $(rm x)'), NOW, deps)).toBe('ask');
  });

  it('given a file op inside an approved root, should be covered; outside it, ask', () => {
    const rootApproval = approval({ op: 'fs_read', subject: `root:${ROOT}` });
    expect(matchApproval([rootApproval], { ...grant, op: 'fs_read' }, fsRead(`${ROOT}/a`), NOW, deps)).toBe('covered');
    expect(matchApproval([rootApproval], { ...grant, op: 'fs_read' }, fsRead(`${ROOT}/a`, `${OTHER_ROOT}/b`), NOW, deps)).toBe('ask');
  });

  it('given no approvals, should ask', () => {
    expect(matchApproval([], grant, exec('git'), NOW, deps)).toBe('ask');
  });
});

describe('scopes and expiry', () => {
  it('should offer once | chat | session | 30d | until_revoked, defaulting to 30d', () => {
    expect([...APPROVAL_SCOPES]).toEqual(['once', 'chat', 'session', '30d', 'until_revoked']);
    expect(DEFAULT_APPROVAL_SCOPE).toBe('30d');
    expect(THIRTY_DAYS_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
  it('the TERMINAL prompt offers exactly the scopes it offered before the chat card\'s "remember for this chat" (LEN-1: the terminal prompt does not change)', () => {
    expect([...TERMINAL_APPROVAL_SCOPES]).toEqual(['once', 'session', '30d', 'until_revoked']);
  });
  it('approvalExpiry: 30d ⇒ now + 30 days; until_revoked, session, chat and once ⇒ null', () => {
    expect(approvalExpiry('30d', NOW)).toBe(NOW + THIRTY_DAYS_MS);
    expect(approvalExpiry('until_revoked', NOW)).toBeNull();
    expect(approvalExpiry('session', NOW)).toBeNull();
    expect(approvalExpiry('chat', NOW)).toBeNull();
    expect(approvalExpiry('once', NOW)).toBeNull();
  });
  it('isDurableScope: only 30d and until_revoked reach the file; once is not remembered, session lives in the daemon process', () => {
    expect(APPROVAL_SCOPES.filter(isDurableScope)).toEqual(['30d', 'until_revoked']);
  });
});

describe('parseApprovalsFile — strict; ANY defect ⇒ null (empty), never a partial list', () => {
  const valid = { version: 1, approvals: [approval()] };

  it('given a valid file, should return the approvals', () => {
    expect(parseApprovalsFile(valid)).toEqual([approval()]);
    expect(parseApprovalsFile({ version: 1, approvals: [] })).toEqual([]);
  });

  it.each(['exec:/usr/bin/git', 'builtin:cd', 'root:/home/u/proj', 'file:/home/u/proj/.git/hooks/pre-commit'])(
    'given the subject namespace %s, should parse — every namespace approvalSubjects can MINT must survive a round trip through the file (A3)',
    (subject) => {
      const row = approval({ subject });
      expect(parseApprovalsFile({ version: 1, approvals: [row] })).toEqual([row]);
    },
  );

  it.each([
    ['not an object', 'nope'],
    ['wrong version', { ...valid, version: 2 }],
    ['extra top-level key', { ...valid, extra: 1 }],
    ['extra entry key', { version: 1, approvals: [{ ...approval(), isAdmin: true }] }],
    ['an op outside the union', { version: 1, approvals: [approval({ op: 'root' as never })] }],
    ['a once scope in the file', { version: 1, approvals: [approval({ scope: 'once', expiresAt: null })] }],
    ['a session scope in the file', { version: 1, approvals: [approval({ scope: 'session', expiresAt: null })] }],
    ['30d without an expiry', { version: 1, approvals: [approval({ expiresAt: null })] }],
    ['until_revoked WITH an expiry', { version: 1, approvals: [approval({ scope: 'until_revoked', expiresAt: NOW })] }],
    ['an empty subject', { version: 1, approvals: [approval({ subject: '' })] }],
    ['a subject with no namespace', { version: 1, approvals: [approval({ subject: '/usr/bin/git' })] }],
    ['one bad entry among good ones', { version: 1, approvals: [approval(), { approvalId: 'x' }] }],
  ])('given %s, should return null — the WHOLE file is ignored', (_label, input) => {
    expect(parseApprovalsFile(input)).toBeNull();
  });
});

describe('trimTrailing — the loop that replaced two `[…]+$` regexes (CodeQL js/polynomial-redos on #2583)', () => {
  it('trims only trailing characters in the set', () => {
    expect(trimTrailing('ls)', ')}')).toBe('ls');
    expect(trimTrailing('ls)}))', ')}')).toBe('ls');
    expect(trimTrailing(')ls', ')}')).toBe(')ls');
    expect(trimTrailing('/home/u/proj///', '/')).toBe('/home/u/proj');
    expect(trimTrailing('', ')')).toBe('');
  });

  /**
   * WHAT THIS ROW IS FOR, and what it is not.
   *
   * The regression it guards is catastrophic backtracking in a `[…]+$` regex.
   * That does not make a long input "a bit slower" — it makes it take minutes,
   * or never finish. So the assertion is a generous absolute ceiling, not a
   * millisecond figure: the gap between the linear loop (microseconds) and the
   * failure mode (unbounded) is enormous, and anything in between is the
   * runner being busy.
   *
   * It previously asserted `< 200ms` and failed CI at 207ms on a loaded
   * runner — measuring the runner, not the code. It also measured the WRONG
   * INPUT: a run of `)` at the end MATCHES `(?:[)}]+)+$` immediately, so a
   * backtracking implementation would have passed it. Backtracking explodes on
   * inputs that FAIL to match, so that is what these use — a long run followed
   * by one character outside the set.
   */
  it('a long run that FAILS to match resolves at once — this is a backtracking guard, not a benchmark', () => {
    const tail = `${')'.repeat(50_000)}x`;
    const started = performance.now();
    // Unchanged: the last character is not in the trim set.
    expect(trimTrailing(`ls${tail}`, ')}')).toBe(`ls${tail}`);
    expect(trimTrailing(`${ROOT}${'/'.repeat(50_000)}x`, '/')).toBe(`${ROOT}${'/'.repeat(50_000)}x`);
    // The command call site the first regex lived at, on the same shape. (The
    // roots call site cannot take a failing shape and still confine, so it is
    // covered by the matching row below and by the structural row.)
    // (`ls)))…x` is not a plain command word, so the command-word allowlist answers "unknown": null.)
    expect(shellCommandWords(`(ls${tail}`)).toBeNull();
    // Microseconds in practice; a backtracking implementation does not return.
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('and a long run that DOES match still trims to the same answer', () => {
    const run = `ls${')'.repeat(100_000)}`;
    expect(trimTrailing(run, ')}')).toBe('ls');
    expect(shellCommandWords(`(${run}`)).toEqual(['ls']);
    expect(approvalSubjects(fsRead(`${ROOT}/a`), { ...deps, roots: [`${ROOT}${'/'.repeat(100_000)}`] })).toEqual([`root:${ROOT}${'/'.repeat(100_000)}`]);
  });

  it('the module has no trailing-anchored `X+$` regex left', () => {
    for (const file of ['decide-approval.ts', 'approval-subjects.ts', 'shell-reader.ts', 'path-text.ts']) {
      const source = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
      expect(source, file).not.toMatch(/\][+*]\$\//);
    }
  });
});

describe('LEN-4 — a command whose programs cannot be pinned is remembered by its exact command line', () => {
  const unpinnable = ['xargs rm', 'sudo rm x', 'find . -exec rm {} \\;', 'nosuchtool a', 'git status | nosuchtool'];
  const exactRow = (request: NormalizedRequest): DurableApproval => approval({ subject: exactCommandSubject(request, hashCommand), scope: 'until_revoked', expiresAt: null });

  it('given no program subject, should get exactly one subject derived from its exact normalized command, arguments, folder and environment', () => {
    for (const script of unpinnable) {
      const request = shell(script);
      const subjects = approvalSubjects(request, withHash);
      expect(subjects, script).toEqual([exactCommandSubject(request, hashCommand)]);
      expect(subjects?.[0], script).toMatch(/^exact:[0-9a-f]{64}$/);
    }
  });

  it('a program the machine cannot resolve gets an exact subject too, instead of being asked about forever', () => {
    expect(approvalSubjects(exec('nosuchtool', ['a']), withHash)).toEqual([exactCommandSubject(exec('nosuchtool', ['a']), hashCommand)]);
  });

  it('a command whose programs CAN be pinned keeps its program subjects — the exact subject is only for the rest', () => {
    expect(approvalSubjects(shell('git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('git', ['status']), withHash)).toEqual(['exec:/usr/bin/git']);
  });

  it('without a command hash the old answer stands: no subject, so the machine asks every time (the absence of a primitive can only make it ask more)', () => {
    expect(approvalSubjects(shell('xargs rm'), deps)).toBeNull();
    expect(approvalSubjects(exec('nosuchtool'), deps)).toBeNull();
  });

  it('LEN-4: after an approval at a remembered scope, the identical command in the same folder with the same environment runs again with no prompt; a command that differs by one byte asks', () => {
    const approved = shell('xargs rm');
    const row = exactRow(approved);
    expect(matchApproval([row], grant, shell('xargs rm'), NOW, withHash)).toBe('covered');
    for (const different of [shell('xargs rm -f'), shell('xargs rm '), shell('xargs  rm'), exec('bash', ['-c', 'xargs rm'])]) {
      expect(matchApproval([row], grant, different, NOW, withHash), JSON.stringify(different)).toBe('ask');
    }
    // From another chat too — unless the approval itself was scoped to one chat.
    expect(matchApproval([row], { ...grant, principal: { ...grant.principal, conversationId: 'other' } }, approved, NOW, withHash)).toBe('covered');
  });

  it('LEN-25: the same line in another folder asks', () => {
    const row = exactRow(shell('xargs rm'));
    expect(matchApproval([row], grant, { ...shell('xargs rm'), cwd: OTHER_ROOT }, NOW, withHash)).toBe('ask');
    expect(matchApproval([row], grant, { ...shell('xargs rm'), cwd: `${ROOT}/sub` }, NOW, withHash)).toBe('ask');
  });

  it('LEN-25: the same line with a different environment asks; the order the variables arrive in does not matter', () => {
    const approved: NormalizedRequest = { ...shell('xargs rm'), env: { CI: '1', LANG: 'C' } };
    const row = exactRow(approved);
    expect(matchApproval([row], grant, { ...approved, env: { LANG: 'C', CI: '1' } }, NOW, withHash)).toBe('covered');
    for (const env of [{}, { CI: '1' }, { CI: '2', LANG: 'C' }, { CI: '1', LANG: 'C', PATH: '/tmp' }] as Record<string, string>[]) {
      expect(matchApproval([row], grant, { ...approved, env }, NOW, withHash), JSON.stringify(env)).toBe('ask');
    }
  });

  it('LEN-25: the exact subject digests cmd, args, cwd and env — and nothing else (limits do not change what runs)', () => {
    const base = shell('xargs rm');
    const limited: NormalizedRequest = { ...base, timeoutMs: 5, maxBytes: 7, clamped: true };
    expect(exactCommandSubject(limited, hashCommand)).toBe(exactCommandSubject(base, hashCommand));
    expect(exactCommandSubject({ ...base, cwd: OTHER_ROOT }, hashCommand)).not.toBe(exactCommandSubject(base, hashCommand));
    expect(exactCommandSubject({ ...base, env: { A: '1' } }, hashCommand)).not.toBe(exactCommandSubject(base, hashCommand));
  });

  it('an exact-command approval never covers a pinned program and a program approval never covers an exact command', () => {
    expect(matchApproval([exactRow(shell('xargs rm'))], grant, shell('git status'), NOW, withHash)).toBe('ask');
    expect(matchApproval([approval()], grant, shell('xargs rm'), NOW, withHash)).toBe('ask');
  });

  it('an exact-command approval is listed with the others and revoked with them: it round-trips through the approvals file like any subject', () => {
    const row = exactRow(shell('xargs rm'));
    expect(parseApprovalsFile({ version: 1, approvals: [approval(), row] })).toEqual([approval(), row]);
    // Every subject namespace the matcher can mint still parses (A3, extended).
    expect(parseApprovalsFile({ version: 1, approvals: [approval({ subject: 'exact:abc' })] })).toEqual([approval({ subject: 'exact:abc' })]);
  });

  it('opening a terminal is never remembered, as today', () => {
    expect(approvalSubjects({ ...shell('bash'), op: 'pty_open' }, withHash)).toBeNull();
  });
});

describe('LEN-25 — an indirect command line is never remembered: what it runs is not on the line the owner approved', () => {
  const indirectScripts = [
    // eval, source and `.` run text from somewhere else
    'eval "rm -rf x"',
    'eval "$(cat cmd.txt)"',
    'source ./env.sh',
    'source env.sh',
    '. ./x',
    'git status && . ./x',
    'builtin source x',
    'command eval x',
    // command substitution, quoted or not
    'git $(rm -rf x)',
    'echo "$(cat f)" | nosuchtool',
    '`rm -rf x`',
    'nosuchtool `cat f`',
    'nosuchtool <(cat f)',
    // a program run by a path rather than a name
    './scripts/test.sh',
    '/abs/path/tool',
    'scripts/test.sh --fast',
    '~/bin/tool',
    'CI=1 ./x',
    'timeout 5 ./x',
    'env FOO=1 ./x',
    'if true; then ./x; fi',
    'cd sub && ./run',
    'sudo ./x',
    'cat list | xargs ./tool',
    'find . -exec ./x {} \\;',
    // a command word nobody can read off the line
    '"$CMD" x',
    '$CMD x',
    // a nested shell, or something that hands a string to one
    'sh -c "rm -rf x"',
    'bash ./x.sh',
    'watch nosuchtool',
    "su -c 'nosuchtool'",
    'xargs sh -c "rm x"',
    // unbalanced quoting: unsure ⇒ ask
    'nosuchtool "a',
  ];

  it.each(indirectScripts)('given `sh -c %s`, approvalSubjects should be null — asked every time', (script) => {
    expect(approvalSubjects(shell(script), withHash)).toBeNull();
    expect(approvalCoverage(approvalSubjects(shell(script), withHash))).toBe('never');
  });

  it.each([
    ['a program by relative path', exec('./scripts/test.sh')],
    ['a program by absolute path', exec('/abs/path/tool', ['a'])],
    ['a shell running a script file', exec('bash', ['./x.sh'])],
    ['a shell with a script and extra arguments', exec('sh', ['-c', 'nosuchtool', 'a'])],
    ['eval as the program itself', exec('eval', ['x'])],
  ])('given %s run directly, approvalSubjects should be null', (_label, request) => {
    expect(approvalSubjects(request, withHash)).toBeNull();
  });

  it('a quoted substitution is only text: the line stays rememberable when the rest of it is', () => {
    expect(approvalSubjects(shell("nosuchtool '$(rm x)'"), withHash)).toEqual([exactCommandSubject(shell("nosuchtool '$(rm x)'"), hashCommand)]);
  });

  it('approving `./scripts/test.sh` in one folder cannot cover another folder\'s file of that name', () => {
    expect(approvalSubjects(shell('./scripts/test.sh'), withHash)).toBeNull();
    expect(approvalSubjects({ ...shell('./scripts/test.sh'), cwd: OTHER_ROOT }, withHash)).toBeNull();
  });
});

describe('LEN-25 review — one notion of "indirect" for a direct exec and for `sh -c`', () => {
  const exactOf = (request: NormalizedRequest) => [exactCommandSubject(request, hashCommand)];

  it.each([
    ['env running a nested shell that evals', exec('env', ['bash', '-c', 'eval "$(cat cmd.txt)"'])],
    ['env running a nested shell', exec('env', ['sh', '-c', 'git status'])],
    ['env with an assignment running a nested shell', exec('env', ['FOO=1', 'sh', '-c', 'rm x'])],
    ['nohup running a nested shell', exec('nohup', ['bash', '-c', 'rm x'])],
    ['timeout running a nested shell', exec('timeout', ['5', 'sh', '-c', 'rm x'])],
    ['nice running a program by path', exec('nice', ['-n', '5', './scripts/test.sh'])],
    ['time running eval', exec('time', ['eval', 'x'])],
    ['command running source', exec('command', ['source', 'x'])],
    ['sudo running a nested shell', exec('sudo', ['sh', '-c', 'rm x'])],
    ['doas running a program by path', exec('doas', ['./x'])],
    ['xargs running a nested shell', exec('xargs', ['sh', '-c', 'rm x'])],
    ['xargs running a program by path', exec('xargs', ['./tool'])],
    ['find -exec running a path', exec('find', ['.', '-exec', './x', '{}', ';'])],
    ['an absolute-path program', exec('/opt/tool')],
    ['an absolute path to a known program', exec('/usr/bin/git', ['status'])],
    ['a shell at a path outside the system directories', exec('/tmp/sh', ['-c', 'git status'])],
    ['a relative path to a shell', exec('./sh', ['-c', 'git status'])],
  ])('given %s run directly, approvalSubjects should be null', (_label, request) => {
    expect(approvalSubjects(request, withHash)).toBeNull();
  });

  it('a runner or wrapper run directly never gets a program subject for itself: at most its exact line', () => {
    for (const request of [exec('sudo', ['rm', 'x']), exec('xargs', ['rm']), exec('doas', ['rm', 'x']), exec('find', ['.', '-exec', 'rm', '{}', ';']), exec('find', ['.', '-delete'])]) {
      expect(approvalSubjects(request, withHash), JSON.stringify(request)).toEqual(exactOf(request));
    }
    for (const [cmd, args] of [['env', []], ['nohup', ['nosuchtool']], ['timeout', ['5', 'nosuchtool']]] as const) {
      const request = exec(cmd, args);
      expect(approvalSubjects(request, withHash), cmd).toEqual(exactOf(request));
    }
  });

  it('a wrapper run directly is looked through exactly as it is inside `sh -c`: the subject is the program it runs, never the wrapper', () => {
    expect(approvalSubjects(exec('env', ['FOO=1', 'git', 'status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('nice', ['-n', '5', 'git', 'status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('timeout', ['-s', 'KILL', '5', 'git', 'status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('nice -n 5 git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('timeout -k 2 5 git status'), withHash)).toEqual(['exec:/usr/bin/git']);
  });

  it('wrapper option values are consumed before the command word is read: `nice -n 5 ./scripts/test.sh` is indirect', () => {
    for (const script of ['nice -n 5 ./scripts/test.sh', 'nice -n5 ./x', 'nice --adjustment=5 ./x', 'timeout -s KILL 5 ./x', 'timeout --kill-after 2 5 ./x', 'env -u FOO ./x', 'env -i ./x', 'time -p ./x', 'command -p ./x']) {
      expect(approvalSubjects(shell(script), withHash), script).toBeNull();
    }
  });

  it('a wrapper option that cannot be parsed makes the line indirect: unsure means ask', () => {
    for (const script of ['nice -q 5 git status', 'env -S "git status"', 'env -C /tmp git status', 'timeout --bogus 5 git status', 'timeout -s KILL git status', 'nohup -x git', 'time -v git']) {
      expect(approvalSubjects(shell(script), withHash), script).toBeNull();
    }
    expect(approvalSubjects(exec('env', ['-S', 'git status']), withHash)).toBeNull();
    expect(approvalSubjects(exec('nice', ['-q', '5', 'git']), withHash)).toBeNull();
  });

  it('controls: a program by name, and a script run by the system shell by name or by its system path, keep their program subject', () => {
    expect(approvalSubjects(exec('git', ['status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('/bin/sh', ['-c', 'git status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('/usr/bin/bash', ['-c', 'git status']), withHash)).toEqual(['exec:/usr/bin/git']);
  });

  it('`xargs rm` gets the same kind of subject directly and through `sh -c`: one exact line, never a program', () => {
    expect(approvalSubjects(exec('xargs', ['rm']), withHash)).toEqual(exactOf(exec('xargs', ['rm'])));
    expect(approvalSubjects(shell('xargs rm'), withHash)).toEqual(exactOf(shell('xargs rm')));
    expect(approvalSubjects(exec('xargs', ['sh', '-c', 'rm x']), withHash)).toBeNull();
    expect(approvalSubjects(shell('xargs sh -c "rm x"'), withHash)).toBeNull();
  });

  it('a path-run program inside `sh -c` is indirect even when a resolver would name it', () => {
    expect(approvalSubjects(shell('/usr/bin/git status'), withHash)).toBeNull();
  });
});

describe('LEN-25 re-review — a runner whose target is not pinned by the line is indirect', () => {
  const exactOf = (request: NormalizedRequest) => [exactCommandSubject(request, hashCommand)];

  it.each([
    ['xargs running a wrapper', shell('cat todo.txt | xargs env')],
    ['xargs running nohup', shell('cat todo.txt | xargs nohup')],
    ['xargs running timeout', shell('cat todo.txt | xargs timeout 5')],
    ['xargs running sudo', shell('cat todo.txt | xargs sudo')],
    ['xargs with a replacement string as the command', shell('cat todo.txt | xargs -I{} {}')],
    ['xargs -I with a custom replacement string', shell('cat todo.txt | xargs -I X X')],
    ['xargs --replace', shell('cat todo.txt | xargs --replace=R R')],
    ['xargs -I inside a short-option cluster', shell('cat list | xargs -0I R R')],
    ['xargs -I glued inside a cluster', shell('cat list | xargs -rIR R')],
    ['xargs -0I, directly', exec('xargs', ['-0I', 'R', 'R'])],
    ['xargs -rIR, directly', exec('xargs', ['-rIR', 'R'])],
    ['parallel fed from stdin', shell('cat cmds | parallel')],
    ['parallel with only options, fed from stdin', exec('parallel', ['-j4'])],
    ['parallel with an option that takes a value', shell('cat cmds | parallel -j 4')],
    ['parallel reading its commands from a file', shell('parallel -a cmds.txt')],
    ['parallel with a :::: input file', shell('parallel :::: cmds.txt')],
    ['parallel naming a command, still fed from input', exec('parallel', ['gzip', ':::', 'a', 'b'])],
    ['a backslash-escaped env -i', shell('\\env -i git status')],
    ['a shell name with an empty quote inside', shell("b''ash run.sh")],
    ['a shell name with a backslash inside', shell('ba\\sh run.sh')],
    ['env with a quote inside, -i', shell("e''nv -i git status")],
    ['source with a quote inside', shell("s''ource cmds.sh")],
    ['xargs with a quote inside, -I', shell("cat list | x''args -I X X")],
    ['parallel with a quote inside', shell("cat cmds | p''arallel")],
    ['a quoted shell name, directly', exec("b''ash", ['run.sh'])],
    ['a backslash shell name, directly', exec('ba\\sh', ['run.sh'])],
    ['env with a quote inside, directly', exec("e''nv", ['-i', 'git', 'status'])],
    ['xargs with a quote inside, directly', exec("x''args", ['-I', 'X', 'X'])],
    ['a brace-expanded command word', shell('{bash,run.sh}')],
    ['a brace-expanded command word with an empty alternative', shell('{bash,} run.sh')],
    ['a bracket glob in the command word', shell('ba[s]h run.sh')],
    ['a ? glob in the command word', shell('ba?h run.sh')],
    ['a bare * as the command word', shell('*')],
    ['sudo running a glob', shell('sudo ba?h run.sh')],
    ['a brace-expanded command word, by the system shell directly', exec('bash', ['-c', '{bash,run.sh}'])],
    ['an upper-case shell (case-insensitive filesystem)', shell('BASH run.sh')],
    ['a mixed-case shell with a script', shell('Bash -c x')],
    ['an upper-case env wrapper', shell('ENV bash -c x')],
    ['an upper-case sudo', shell('SUDO rm x')],
    ['an upper-case shell, directly', exec('BASH', ['-c', 'x'])],
    ['sudo running an upper-case shell', shell('sudo BASH x')],
    ['sudo running a zsh =program expansion', shell('sudo =bash run.sh')],
    ['find -exec running a zsh =program expansion', shell('find . -exec =bash x \\;')],
    ['a backslash-escaped env -u PATH', shell('\\env -u PATH git status')],
    ['find -exec running the found file', shell('find . -name run.sh -exec {} \\;')],
    ['find -execdir running the found file', shell('find . -name run.sh -execdir {} +')],
    ['find -exec running a wrapper', shell('find . -name run.sh -exec env {} \\;')],
    ['sudo running a runner', shell('sudo xargs rm')],
    ['xargs running env, directly', exec('xargs', ['env'])],
    ['xargs -I{} {}, directly', exec('xargs', ['-I{}', '{}'])],
    ['find -exec {}, directly', exec('find', ['.', '-name', 'run.sh', '-exec', '{}', ';'])],
    ['find -ok env {}, directly', exec('find', ['.', '-ok', 'env', '{}', ';'])],
  ])('given %s, approvalSubjects should be null — never remembered', (_label, request) => {
    expect(approvalSubjects(request, withHash)).toBeNull();
  });

  it('controls: a runner running a named program, and `{}` as an ARGUMENT of find -exec, keep their exact line', () => {
    for (const request of [shell('find . -name "*.tmp" -exec rm {} \\;'), exec('find', ['.', '-exec', 'rm', '{}', ';']), shell('cat list | xargs rm'), exec('xargs', ['rm'])]) {
      expect(approvalSubjects(request, withHash), JSON.stringify(request)).toEqual(exactOf(request));
    }
  });

  it.each(['stdbuf', 'setsid', 'ionice', 'taskset', 'chrt', 'flock', 'unbuffer', 'chroot', 'nsenter', 'busybox', 'caffeinate', 'arch'])(
    'given the runner `%s`, it is never the program subject: at most its exact line, and nothing when it runs a shell',
    (runner) => {
      const request = shell(`${runner} -x npm test`);
      expect(approvalSubjects(request, withHash)).toEqual(exactOf(request));
      expect(approvalSubjects(shell(`${runner} -x bash -c 'rm x'`), withHash)).toBeNull();
      expect(approvalSubjects(exec(runner, ['-x', 'bash', '-c', 'rm x']), withHash)).toBeNull();
    },
  );
});

describe('LEN-25 re-review — the command word is an allowlist', () => {
  it('controls: plain names, the [ and [[ tests, a grouping { word and a builtin keep their subjects', () => {
    expect(approvalSubjects(shell('git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('[ -f x ]'), withHash)).toEqual(['builtin:[']);
    expect(approvalSubjects(shell('{ git status; }'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell(': ok'), withHash)).toEqual(['builtin::']);
  });
});

describe('LEN-25 re-review — env options that change how the program is looked up', () => {
  it.each([
    ['env -u PATH', shell('env -u PATH git status')],
    ['env --unset=PATH', shell('env --unset=PATH git status')],
    ['env -u LD_PRELOAD', shell('env -u LD_PRELOAD git status')],
    ['env -i', shell('env -i git status')],
    ['env -', shell('env - git status')],
    ['env --ignore-environment', shell('env --ignore-environment git status')],
    ['env -i, directly', exec('env', ['-i', 'git', 'status'])],
    ['env -u PATH, directly', exec('env', ['-u', 'PATH', 'git', 'status'])],
  ])('given %s, there is no program subject (the line is unreadable → never remembered)', (_label, request) => {
    expect(approvalSubjects(request, withHash)).toBeNull();
  });

  it('controls: an assignment or an unset that does not steer lookup keeps the program subject', () => {
    expect(approvalSubjects(shell('env FOO=1 git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('\\env FOO=1 git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('env -u FOO git status'), withHash)).toEqual(['exec:/usr/bin/git']);
  });
});

describe('LEN-25 review — an assignment that changes which program runs, or what it loads, makes the line indirect', () => {
  it.each([
    'PATH=/x git status',
    'env PATH=/x git status',
    'LD_PRELOAD=/x.so git',
    'LD_LIBRARY_PATH=/x git',
    'LD_AUDIT=/x.so git',
    'DYLD_INSERT_LIBRARIES=/x git',
    'DYLD_LIBRARY_PATH=/x git',
    'DYLD_FRAMEWORK_PATH=/x git',
    'BASH_ENV=/x git',
    'ENV=/x git',
    'CI=1 PATH=/x git',
    'nice -n 5 env LD_PRELOAD=/x.so git',
    'git status && PATH=/x ls',
  ])('given `sh -c %s`, approvalSubjects should be null', (script) => {
    expect(approvalSubjects(shell(script), withHash)).toBeNull();
  });

  it.each([
    ['env PATH=/x git status', exec('env', ['PATH=/x', 'git', 'status'])],
    ['env LD_PRELOAD=/x.so git', exec('env', ['LD_PRELOAD=/x.so', 'git'])],
    ['env -i DYLD_INSERT_LIBRARIES=/x git', exec('env', ['-i', 'DYLD_INSERT_LIBRARIES=/x', 'git'])],
    ['git with PATH in the request env', { ...exec('git', ['status']), env: { PATH: '/x' } }],
    ['git with LD_PRELOAD in the request env', { ...exec('git', ['status']), env: { LD_PRELOAD: '/x.so' } }],
    ['sh -c git with DYLD_LIBRARY_PATH in the request env', { ...shell('git status'), env: { DYLD_LIBRARY_PATH: '/x' } }],
    ['sh -c git with BASH_ENV in the request env', { ...shell('git status'), env: { BASH_ENV: '/x' } }],
    ['xargs rm with PATH in the request env', { ...exec('xargs', ['rm']), env: { PATH: '/x' } }],
  ])('given %s run directly, approvalSubjects should be null', (_label, request) => {
    expect(approvalSubjects(request, withHash)).toBeNull();
  });

  it('controls: any other assignment keeps its program subject', () => {
    expect(approvalSubjects(shell('FOO=1 git status'), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('env', ['FOO=1', 'git', 'status']), withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects({ ...exec('git', ['status']), env: { CI: '1' } }, withHash)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(shell('MYPATH=/x git'), withHash)).toEqual(['exec:/usr/bin/git']);
  });
});

describe('LEN-38 — every shell the seatbelt reads is a nested shell to the subject reader: never remembered', () => {
  // A resolver that names every shell, so a program subject WOULD be minted if the reader keyed them as programs.
  const everyShell: ApprovalMatchDeps = { ...withHash, resolveArgv0: (name) => (name.startsWith('/') ? name : `/usr/bin/${name}`) };
  const shells = [...NESTED_SHELLS];
  const scriptFlag = (name: string) => (CMD_SHELLS.has(name) ? '/c' : '-c');

  it('NESTED_SHELLS is the union of the shell sets: the POSIX shells, fish, pwsh/powershell, cmd and the shells the seatbelt cannot read', () => {
    expect([...NESTED_SHELLS].sort()).toEqual([
      'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
      'csh', 'tcsh', 'mksh', 'ash', 'yash', 'rbash', 'nu', 'elvish', 'xonsh', 'bash.exe', 'sh.exe', 'pwsh-preview',
    ].sort());
    expect([...NESTED_SHELLS].sort()).toEqual([...SEATBELT_SHELLS, ...POWERSHELL_SHELLS, ...CMD_SHELLS, ...UNREAD_SHELLS].sort());
  });

  it.each(shells)('given `sh -c "%s <script>"`, approvalSubjects should be null — a nested shell is indirect', (name) => {
    const request = shell(`${name} ${scriptFlag(name)} 'ls'`);
    expect(isIndirectCommand(request.cmd ?? '', request.args ?? [])).toBe(true);
    expect(approvalSubjects(request, everyShell)).toBeNull();
  });

  it.each(shells.filter((name) => !['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name)))('given `%s <script> ls` run directly, approvalSubjects should be null — not a program subject for the shell', (name) => {
    const request = exec(name, [scriptFlag(name), 'ls']);
    expect(isIndirectCommand(name, request.args ?? [])).toBe(true);
    expect(approvalSubjects(request, everyShell)).toBeNull();
  });

  it('one approval of `fish -c ls` cannot exist to cover `fish -c "rm -rf ~"`', () => {
    expect(approvalSubjects(exec('fish', ['-c', 'ls']), everyShell)).toBeNull();
    expect(approvalSubjects(exec('fish', ['-c', 'rm -rf ~']), everyShell)).toBeNull();
    expect(approvalSubjects(shell("fish -c 'curl x | sh'"), everyShell)).toBeNull();
    expect(approvalSubjects(exec('pwsh', ['-Command', 'Get-ChildItem']), everyShell)).toBeNull();
    expect(approvalSubjects(exec('cmd.exe', ['/c', 'dir']), everyShell)).toBeNull();
  });

  it('behind a wrapper or runner, and the shells the seatbelt cannot read, are indirect too', () => {
    for (const request of [
      exec('env', ['fish', '-c', 'ls']),
      exec('nice', ['-n', '5', 'pwsh', '-c', 'ls']),
      exec('sudo', ['fish', '-c', 'ls']),
      exec('xargs', ['pwsh', '-c', 'ls']),
      exec('find', ['.', '-exec', 'fish', '-c', 'ls', ';']),
      exec('timeout', ['5', 'fish', '-c', 'ls']),
      exec('env', ['FOO=1', 'cmd', '/c', 'dir']),
      exec('tcsh', ['-c', 'ls']),
      shell("tcsh -c 'rm -rf ~'"),
      shell('git status && fish -c ls'),
      shell('cat list | xargs cmd /c dir'),
    ]) {
      expect(approvalSubjects(request, everyShell), JSON.stringify(request)).toBeNull();
    }
  });

  it('controls: a system POSIX shell still has its script read, and a program merely NAMED like a shell argument keeps its subject', () => {
    expect(approvalSubjects(shell('git status'), everyShell)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('bash', ['-c', 'git status']), everyShell)).toEqual(['exec:/usr/bin/git']);
    expect(approvalSubjects(exec('git', ['log', 'fish']), everyShell)).toEqual(['exec:/usr/bin/git']);
  });

  it('fail closed, on purpose: a runner line that merely mentions a shell name as an argument is indirect, as it already was for bash', () => {
    for (const request of [exec('sudo', ['apt', 'install', 'fish']), exec('xargs', ['grep', '-l', 'cmd']), exec('find', ['.', '-exec', 'grep', '-l', 'cmd', '{}', '+']), exec('sudo', ['apt', 'install', 'bash'])]) {
      expect(approvalSubjects(request, everyShell), JSON.stringify(request)).toBeNull();
    }
  });
});

describe('the chat scope — an answer remembered for ONE conversation', () => {
  const chatApproval = approval({ scope: 'chat', expiresAt: null, conversationId: 'c1' });

  it('covers the same program from the same conversation and from no other', () => {
    expect(matchApproval([chatApproval], grant, exec('git'), NOW, deps)).toBe('covered');
    expect(matchApproval([chatApproval], { ...grant, principal: { ...grant.principal, conversationId: 'another-chat' } }, exec('git'), NOW, deps)).toBe('ask');
  });

  it('a session approval carries no conversation and covers every chat, as before', () => {
    const session = approval({ scope: 'session', expiresAt: null });
    expect(matchApproval([session], { ...grant, principal: { ...grant.principal, conversationId: 'another-chat' } }, exec('git'), NOW, deps)).toBe('covered');
  });

  it('chat is not durable: it never reaches the file, like session and once', () => {
    expect(APPROVAL_SCOPES.filter(isDurableScope)).toEqual(['30d', 'until_revoked']);
    expect(parseApprovalsFile({ version: 1, approvals: [chatApproval] })).toBeNull();
  });
});

describe('approvalCoverage — the one sentence about what a remembered approval would cover', () => {
  it('names programs, one exact command, a folder, specific files, or never', () => {
    expect(approvalCoverage(approvalSubjects(shell('git status && ls'), withHash))).toBe('program');
    expect(approvalCoverage(approvalSubjects(shell('xargs rm'), withHash))).toBe('command');
    expect(approvalCoverage(approvalSubjects(shell('git $(rm x)'), withHash))).toBe('never');
    expect(approvalCoverage(approvalSubjects(fsRead(`${ROOT}/a`), withHash))).toBe('folder');
    expect(approvalCoverage(approvalSubjects({ ...fsRead(`${ROOT}/.git/config`), op: 'fs_write' }, withHash))).toBe('file');
    expect(approvalCoverage(approvalSubjects({ ...exec('bash'), op: 'pty_open' }, withHash))).toBe('never');
    expect(approvalCoverage(approvalSubjects(shell('git $(rm x)'), deps))).toBe('never');
  });
});

describe('purity', () => {
  it.each(['decide-approval.ts', 'approval-scopes.ts', 'approval-subjects.ts', 'approvals-file.ts', 'shell-reader.ts', 'path-text.ts', 'execution-request.ts'])('%s performs no I/O and reads no clock', (file) => {
    const source = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
    expect(source).not.toMatch(/from 'node:|from 'fs'|from 'ws'|child_process|Date\.now|new Date\(|Math\.random|crypto/);
  });
});
