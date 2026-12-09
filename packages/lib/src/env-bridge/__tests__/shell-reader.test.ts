/**
 * LEN-37 — one shell reader for the always-ask seatbelt and the approval
 * subjects. The two consumers read the same line under different policies
 * (the seatbelt must never miss a command; the subjects must fail closed),
 * and these rows pin that they never disagree in the direction that matters:
 *
 *   - every wrapper option, read by each consumer, from the ONE table;
 *   - a seeded property test over composed scripts: whatever the seatbelt
 *     sees deleting, a program approval cannot cover without naming the
 *     deleter; whatever the subjects call direct, the seatbelt can read.
 */
import { describe, expect, it } from 'vitest';
import { alwaysAskCommand } from '../always-ask';
import { isIndirectCommand, shellCommandWords } from '../approval-subjects';
import { COMMAND_WRAPPERS, ENV_ASSIGNMENT, SHELL_FAMILIES, NESTED_SHELLS, SEATBELT_SHELLS, SCRIPT_SHELLS, dequote, splitCommands, stripKeywords, type WrapperOption } from '../shell-reader';

const HOME = '/Users/me';
const seatbelt = (script: string) => alwaysAskCommand({ cmd: 'sh', args: ['-c', script], cwd: '/p' }, { homedir: HOME });
const indirect = (script: string) => isIndirectCommand('sh', ['-c', script]);

/** A value each valued option is given in the rows below; one its subject check (if any) accepts. */
const SAMPLE_VALUES: Readonly<Record<string, string>> = { 'env u': 'FOO', 'env S': 'true', 'env C': '/tmp', 'nice n': '5', 'timeout k': '5', 'timeout s': 'KILL' };

function sampleFor(wrapper: string, option: WrapperOption): string {
  return SAMPLE_VALUES[`${wrapper} ${option.short ?? option.long}`] ?? 'root';
}

/** Every way the option can be written: `-x v`, `-xv`, `--long v`, `--long=v` (flags: `-x`, `--long`). */
function spellings(wrapper: string, option: WrapperOption): string[][] {
  const value = sampleFor(wrapper, option);
  const out: string[][] = [];
  if (option.short !== undefined) out.push(option.takesValue ? [`-${option.short}`, value] : [`-${option.short}`]);
  if (option.short !== undefined && option.takesValue) out.push([`-${option.short}${value}`]);
  if (option.long !== undefined) out.push(option.takesValue ? [option.long, value] : [option.long]);
  if (option.long !== undefined && option.takesValue) out.push([`${option.long}=${value}`]);
  return out;
}

describe('the wrapper table — what each consumer does with every option', () => {
  const rows: [string, string, WrapperOption, string[]][] = [];
  for (const [wrapper, entry] of Object.entries(COMMAND_WRAPPERS)) {
    for (const option of entry.options ?? []) {
      for (const spelled of spellings(wrapper, option)) rows.push([`${wrapper} ${spelled.join(' ')}`, wrapper, option, spelled]);
    }
  }

  it('lists at least one option row for every wrapper whose options it knows', () => {
    const named = new Set(rows.map(([, wrapper]) => wrapper));
    for (const [wrapper, entry] of Object.entries(COMMAND_WRAPPERS)) {
      if ((entry.options ?? []).length > 0) expect(named.has(wrapper), wrapper).toBe(true);
    }
  });

  it.each(rows)('%s rm -rf ~', (_label, wrapper, option, spelled) => {
    const entry = COMMAND_WRAPPERS[wrapper]!;
    const operand = entry.operand === 'duration' ? ['5'] : [];
    const script = [wrapper, ...spelled, ...operand, 'rm', '-rf', '~'].join(' ');
    // The seatbelt looks through the option (and its value) to the deleter.
    expect(seatbelt(script), script).toBe('delete_home');
    if (entry.role === 'runner') {
      // A runner is never the program an approval is keyed on.
      expect(shellCommandWords(script), script).toBeNull();
    } else if (option.subjects !== undefined) {
      // An option the subjects read leaves the program pinned.
      expect(shellCommandWords(script), script).toEqual(['rm']);
    } else {
      // Any other option changes what runs: the line is indirect, never remembered.
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a wrapper option nobody listed: the seatbelt steps over it, the subjects call the line indirect', () => {
    for (const wrapper of ['env', 'nice', 'timeout', 'time', 'command', 'nohup', 'builtin']) {
      const operand = COMMAND_WRAPPERS[wrapper]!.operand === 'duration' ? ' 5' : '';
      const script = `${wrapper} -Q${operand} rm -rf ~`;
      expect(seatbelt(script), script).toBe('delete_home');
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a runner whose options the table does not list (D-3, revised): the seatbelt reads the deleter it runs; the subjects never key on it', () => {
    for (const [runner, entry] of Object.entries(COMMAND_WRAPPERS)) {
      if (entry.options !== undefined) continue;
      expect(entry.role).toBe('runner');
      expect(seatbelt(`${runner} rm -rf ~`), runner).toBe('delete_home');
      expect(shellCommandWords(`${runner} rm -rf x`), runner).toBeNull();
    }
  });
});

describe('the shell table — one family per name, every name a nested shell', () => {
  it('derives every set from SHELL_FAMILIES', () => {
    expect([...NESTED_SHELLS].sort()).toEqual(Object.keys(SHELL_FAMILIES).sort());
    for (const shell of SCRIPT_SHELLS) expect(SEATBELT_SHELLS.has(shell)).toBe(true);
    for (const shell of Object.keys(SHELL_FAMILIES)) expect(shellCommandWords(`${shell} -c ls`), shell).toBeNull();
  });
});

describe('splitCommands — one tokenizer, two policies', () => {
  it('reads comments, here-documents and here-strings the same way under both policies', () => {
    const script = "cat > notes.md <<'EOF'\nIt's done\nEOF\nls # don't\ngrep x <<<word";
    const expected = [['cat', '>', 'notes.md'], ['ls'], ['grep', 'x', '<<<word']];
    expect(splitCommands(script, 'seatbelt')).toEqual(expected);
    expect(splitCommands(script, 'subjects')).toEqual(expected);
    expect(shellCommandWords(script)).toEqual(['cat', 'ls', 'grep']);
  });

  it('under subjects, any substitution — quoted, unquoted, in a here-document body (D-4) or its delimiter — is unreadable; the seatbelt keeps it as words', () => {
    for (const script of ['echo "$(rm x)"', 'echo `rm x`', 'echo ${X}', 'diff <(ls) x', 'echo $((1 + 2))', "cat <<EOF\n$(rm x)\nEOF", "cat <<'EOF'\n`rm x`\nEOF", 'cat <<$X\nhi\n$X']) {
      expect(splitCommands(script, 'subjects'), script).toBeNull();
      expect(indirect(script), script).toBe(true);
    }
    expect(splitCommands('echo "$(rm x)"', 'seatbelt')).toEqual([['echo', '"$(rm x)"']]);
    // A comment is not run, so what it holds is not a substitution.
    expect(shellCommandWords('ls # $(rm x)')).toEqual(['ls']);
    // Single quotes are literal.
    expect(shellCommandWords("echo '$(rm x)'")).toEqual(['echo']);
  });

  it('a here-document or here-string fed to a shell, eval or source is unreadable under both policies', () => {
    for (const script of ['bash <<EOF\nls\nEOF', 'cat <<EOF | sh\nls\nEOF', 'sh <<<ls', 'eval <<<ls', 'source /dev/stdin <<EOF\nls\nEOF']) {
      expect(splitCommands(script, 'seatbelt'), script).toBeNull();
      expect(splitCommands(script, 'subjects'), script).toBeNull();
      expect(seatbelt(script), script).toBe('unreadable_script');
      expect(indirect(script), script).toBe(true);
    }
  });

  it('stripKeywords: the seatbelt drops leading keywords; the subjects also drop closers anywhere and runs nothing for `for`', () => {
    expect(stripKeywords(['then', 'rm', 'x'], 'seatbelt')).toEqual(['rm', 'x']);
    expect(stripKeywords(['then', 'rm', 'x'], 'subjects')).toEqual(['rm', 'x']);
    expect(stripKeywords(['(ls)'], 'subjects')).toEqual(['ls']);
    expect(stripKeywords(['fi'], 'subjects')).toBeNull();
    expect(stripKeywords(['for', 'f', 'in', 'a'], 'subjects')).toBeNull();
  });

  it('a word that names an Object.prototype member is a word, never a keyword or a wrapper', () => {
    for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(stripKeywords([word, 'rm', '-rf', '~'], 'seatbelt'), word).toEqual([word, 'rm', '-rf', '~']);
      expect(seatbelt(`${word} rm -rf ~`), word).toBeNull();
    }
  });
});

describe('a shell later on the line is an argument once every wrapper was read exactly (found by the property below)', () => {
  it('the seatbelt reads past a wrapper to a shell only when the strict reading of the wrapper chain is unsure', () => {
    // Every wrapper option is known: `ls` runs, and the shell words are its arguments.
    expect(seatbelt('nice ls sh -c "\'"')).toBeNull();
    expect(shellCommandWords('nice ls sh -c "\'"')).toEqual(['ls']);
    expect(seatbelt('env ls bash -c "rm -rf ~"')).toBeNull();
    // A runner, or an option the table cannot place, may hide where the command starts: still read.
    expect(seatbelt("sudo -X sh -c 'rm -rf ~'")).toBe('delete_home');
    expect(seatbelt("nice -Q sh -c 'rm -rf ~'")).toBe('delete_home');
    expect(seatbelt("timeout -Q 5 bash -c 'rm -rf /'")).toBe('delete_root');
  });
});

// ---- what the shell actually runs ----------------------------------------------

/**
 * Scripts and the commands bash 3.2 runs for them, recorded by running each one
 * with every name stubbed as a function that only logs itself (PATH empty, so
 * nothing real runs). These pin the TOKENIZER against the shell itself: the
 * cross-consumer property below compares two readers that share one tokenizer,
 * so it cannot see a bug they share (review of #3120). `ls\r` is not stubbed
 * (bash 3.2 has no `command_not_found_handle`), and neither are `EOF` in the CR row and `2]` in the `$[` row: those rows are filled in by hand.
 */
const BASH_RUNS: readonly (readonly [string, readonly string[]])[] = [
  ["ls \r# ; rm -rf ~", ["ls", "rm"]],
  ["cat <<'E OF'\n'\nE OF\nrm -rf ~\nE", ["cat", "rm", "E"]],
  ["cat <<\"E;F\"\nx\nE;F\nrm -rf ~", ["cat", "rm"]],
  ["cat <<E\\ F\nx\nE F\nrm -rf ~", ["cat", "rm"]],
  ["echo $'\\' X '\nrm -rf ~\necho '", ["echo", "rm"]],
  ["echo $'a\\'b'; rm x", ["echo", "rm"]],
  ["r\\\nm -rf x", ["rm"]],
  ["ls \\\n# ; rm x", ["ls"]],
  ["ls a#b; rm x", ["ls", "rm"]],
  ["ls # x ; rm y", ["ls"]],
  ["echo 'a;b' ; rm x", ["echo", "rm"]],
  ["cat <<-EOF\n\tx\n\tEOF\nrm x", ["cat", "rm"]],
  ["x=1 rm y", ["rm"]],
  ["if ls; then rm x; fi", ["ls", "rm"]],
  ["ls 2>&1 | grep x && rm y", ["ls", "grep", "rm"]],
  ["cat <<'EOF'\nIt's $(rm -rf ~)\nEOF\nls", ["cat", "ls"]],
  ["echo \"a\\\"b\" ; rm x", ["echo", "rm"]],
  ["ls\r; rm x", ["ls\r", "rm"]],
  ["echo $[1 <<2]\nrm -rf ~\n2]", ["echo", "rm", "2]"]],
  ["cat <<EOF\r\nEOF\r\nrm -rf ~\nEOF", ["cat", "rm", "EOF"]],
  ["cat <<EOF |\nx\nEOF\nls", ["cat", "ls"]],
];

/** The command names the seatbelt reading runs, in order, or `null` when it cannot read the script. */
function seatbeltRuns(script: string): string[] | null {
  const commands = splitCommands(script, 'seatbelt');
  if (commands === null) return null;
  return commands.flatMap((tokens) => {
    const words = (stripKeywords(tokens, 'seatbelt') ?? []).map((word) => dequote(word));
    const name = words.find((word) => !ENV_ASSIGNMENT.test(word));
    return name === undefined ? [] : [name];
  });
}

describe('the tokenizer against bash — never a reading that differs from what runs', () => {
  it.each(BASH_RUNS)('%j', (script, runs) => {
    // Unreadable is allowed (both consumers then ask); a different reading never is.
    const seatbeltReading = seatbeltRuns(script);
    if (seatbeltReading !== null) expect(seatbeltReading).toEqual(runs);
    const subjectReading = shellCommandWords(script);
    if (subjectReading !== null) expect(subjectReading).toEqual(runs);
  });

  it('the three shapes from the review: what bash runs is what the seatbelt reads, and the subjects never remember less than runs', () => {
    expect(seatbelt('ls \r# ; rm -rf ~')).toBe('delete_home');
    expect(seatbelt("cat <<'E OF'\n'\nE OF\nrm -rf ~\nE")).toBe('delete_home');
    // dash ends `$'\\'` at its second quote, so the two shells disagree: it asks (unreadable).
    expect(seatbelt("echo $'\\' X '\nrm -rf ~")).not.toBeNull();
    expect(seatbelt('r\\\nm -rf ~')).toBe('delete_home');
    for (const script of ['ls \r# ; rm -rf ~', "cat <<'E OF'\n'\nE OF\nrm -rf ~\nE", "echo $'\\' X '\nrm -rf ~"]) {
      const programs = shellCommandWords(script);
      if (programs !== null) expect(programs, script).toContain('rm');
    }
    // ANSI-C quoting is not read by the subjects at all.
    expect(indirect("echo $'a'")).toBe(true);
  });
});

describe('the /code-review shapes on #3120 (round 1)', () => {
  it('`$[ … ]` is arithmetic: a `<<` in it is no here-document, and the subjects do not read it', () => {
    // To dash the `<<` opens a here-document, so the two shells disagree: it asks (unreadable).
    expect(seatbelt('echo $[1 <<2]\nrm -rf ~\n2]')).not.toBeNull();
    expect(indirect('echo $[1 <<2]\nrm -rf ~\n2]')).toBe(true);
    expect(indirect('echo $[1+2]')).toBe(true);
  });

  it('a carriage return belongs to the here-document delimiter (`<<EOF\\r` ends at `EOF\\r`)', () => {
    const script = 'cat <<EOF\r\nEOF\r\nrm -rf ~\nEOF';
    expect(seatbelt(script)).toBe('delete_home');
    const programs = shellCommandWords(script);
    if (programs !== null) expect(programs).toContain('rm');
  });

  it('a runner with no option table after a readable wrapper (or alone) still has the shell after it read', () => {
    for (const script of ["nohup setsid bash -c 'rm -rf ~'", "nice xargs sh -c 'rm -rf ~'", "timeout 5 stdbuf -oL bash -c 'rm -rf ~'", "setsid bash -c 'rm -rf ~'", "flock /tmp/l sh -c 'rm -rf /'"]) {
      expect(seatbelt(script), script).not.toBeNull();
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a here-document feeding a pipeline that goes on after its body, or `sudo -s` / `su` / `doas -s`, is a script: unreadable', () => {
    for (const script of ['cat <<EOF |\nrm -rf ~\nEOF\nbash', 'cat <<EOF |&\nx\nEOF\nsh', 'sudo -s <<EOF\nrm -rf ~\nEOF', 'sudo -u root -i <<EOF\nrm -rf ~\nEOF', 'su <<EOF\nrm -rf ~\nEOF', 'doas -s <<EOF\nrm -rf ~\nEOF']) {
      expect(seatbelt(script), script).toBe('unreadable_script');
      expect(indirect(script), script).toBe(true);
    }
    // A pipeline that ends on its own line still reads its body as data.
    expect(seatbelt('cat <<EOF | grep x\nrm -rf ~\nEOF\nls')).toBeNull();
  });

  it('`trap`, `alias` and `hash` run or redirect later commands, and so does a builtin that touches PATH: never remembered', () => {
    for (const script of ["trap 'echo hi' EXIT", "alias ls='rm -rf ~'\nls", 'hash -p /bin/rm ls; ls', 'export PATH=/tmp/x; git status', 'read PATH; git status', 'local LD_PRELOAD=/x/y.so; ls', 'unset PATH; ls']) {
      expect(indirect(script), script).toBe(true);
    }
    expect(shellCommandWords('export FOO=1; git status')).toEqual(['export', 'git']);
  });
});

describe('the /code-review shapes on #3120 (round 2)', () => {
  it('an unquoted here-document body joins a backslash-newline before matching the delimiter (`EO\\` ⏎ `F` is `EOF`)', () => {
    // bash 3.2 runs `cat`, then `rm -rf ~`, then `EOF`; dash reads `EOF` as the end instead (re-review at
    // bdb8e938a). The shells disagree, so the seatbelt asks.
    expect(seatbelt('cat <<EOF\nhi\nEO\\\nF\nrm -rf ~\nEOF')).not.toBeNull();
    const programs = shellCommandWords('cat <<EOF\nhi\nEO\\\nF\nrm -rf ~\nEOF');
    if (programs !== null) expect(programs).toContain('rm');
    // A joined `$\` ⏎ `(` is a substitution: the subjects do not read it.
    expect(indirect('cat <<EOF\n$\\\n(rm -rf x)\nEOF')).toBe(true);
    // An ordinary script written through an unquoted here-document with continuations reads normally.
    expect(seatbelt('cat > run.sh <<EOF\ndocker run \\\n  img\nEOF')).toBeNull();
    expect(shellCommandWords('cat > run.sh <<EOF\ndocker run \\\n  img\nEOF')).toEqual(['cat']);
    // An even run of backslashes is escaped backslashes, not a continuation: `EOF` still ends the body.
    expect(shellCommandWords('cat <<EOF\nfoo\\\\\nEOF\nls')).toEqual(['cat', 'ls']);
    // Quoted: no continuation, the body is literal.
    expect(shellCommandWords("cat <<'EOF'\nhi \\\nEOF\nls")).toEqual(['cat', 'ls']);
  });

  it('under subjects an unquoted body may expand only plain variables; arithmetic `$[x]`, `$((x))` or a bare `((x))` is unreadable', () => {
    for (const script of ["x='a[$(rm x)]'\ncat <<EOF\n$[x]\nEOF", 'cat <<EOF\n$((x))\nEOF', "cat <<EOF\n$'a'\nEOF", "x='a[$(rm x)]'; ((x))", "x='a[$(rm x)]'; echo $((x))"]) {
      expect(indirect(script), script).toBe(true);
    }
    expect(shellCommandWords('cat <<EOF\n$HOME $1 $? $@\nEOF')).toEqual(['cat']);
  });

  it('a runner the table did not list behind a wrapper (strace, unshare, …) still has its shell read, and is never a program subject', () => {
    for (const script of ["nice strace sh -c 'rm -rf ~'", "env unshare bash -c 'rm -rf ~'", "nohup systemd-run --user bash -c 'rm -rf ~'", "firejail sh -c 'rm -rf /'"]) {
      expect(seatbelt(script), script).not.toBeNull();
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a runner is looked through to the deleter it runs, after its options and numeric operands', () => {
    for (const script of ['setsid rm -rf ~', 'stdbuf -oL rm -rf ~', 'ionice -c 3 rm -rf ~', 'nice xargs rm -rf ~', 'taskset 0x1 rm -rf /', 'cpulimit -l 50 rm -rf ~', 'nohup setsid -f find ~ -delete']) {
      expect(seatbelt(script), script).not.toBeNull();
    }
    // An ordinary program after a runner stays quiet.
    expect(seatbelt('setsid grep -r x ~')).toBeNull();
  });

  it('`sudo --shell` and `sudo --login` read a here-document or here-string as a script', () => {
    for (const script of ['sudo --shell <<EOF\nrm -rf ~\nEOF', "sudo --login <<< 'rm -rf ~'", 'sudo --shell=/bin/sh <<EOF\nls\nEOF']) {
      expect(seatbelt(script), script).toBe('unreadable_script');
    }
  });

  it('ANSI-C hex, octal, unicode and control escapes are decoded for the seatbelt', () => {
    expect(seatbelt("rm -rf $'\\x2f'")).toBe('delete_root');
    expect(seatbelt("rm -rf $'\\057'")).toBe('delete_root');
    expect(seatbelt("rm -rf $'\\u002f'")).toBe('delete_root');
    expect(seatbelt("rm -rf $'/Users/\\x6de'")).toBe('delete_home');
  });

  it('`let`, and any builtin given an array subscript with an expansion, evaluates arithmetic: never remembered', () => {
    for (const script of ["let 'a[$(rm -rf ~)]'", "printf -v 'a[$(rm x)]' %s y", "read 'a[$(rm x)]'", "unset 'a[$(rm x)]'", 'let x=1']) {
      expect(indirect(script), script).toBe(true);
    }
    expect(shellCommandWords("printf '%s' x")).toEqual(['printf']);
  });
});

describe('where bash and dash read the text differently, the seatbelt asks (re-review at 89223f53e)', () => {
  it('a `$\'…\'` run holding an escaped quote (dash ends it at the first `\'`)', () => {
    for (const script of ["x $'\\'\nrm -rf ~\nx '", "sh -c \"x \\$'\\\\'; rm -rf ~; x '\"", "cat <<$'E\\'OF'\nrm -rf ~\nE\\\nOF"]) {
      expect(seatbelt(script), script).not.toBeNull();
    }
    // No escaped quote: both shells end the run at the same place.
    expect(seatbelt("printf $'a\\tb\\n'")).toBeNull();
  });

  it('a `<<` inside `$[` with a line after it (to dash `$[` is literal, so it opens a here-document)', () => {
    for (const script of ["x $[; cat <<EOF ]\n'\nEOF\nrm -rf ~\n'", 'echo $[1 <<2]\nrm -rf ~']) {
      expect(seatbelt(script), script).not.toBeNull();
    }
    expect(seatbelt('echo $[1 <<2]')).toBeNull();
  });
});

describe('a `<<` the reader and the shell place differently (re-review at 7a816f50c)', () => {
  it('a `<<` inside `${…}` is text to the shell, so with a line after it the seatbelt asks', () => {
    expect(seatbelt('x ${y:-<<EOF}\nrm -rf ~\nEOF}')).not.toBeNull();
    expect(seatbelt('x ${y:-<<EOF}')).toBeNull();
    expect(indirect('x ${y:-<<EOF}\nls')).toBe(true);
  });

  it('a `<<` inside `"$(…)"` opens a here-document in dash and zsh, so with a line after it the seatbelt asks', () => {
    for (const script of ['echo "$(cat <<EOF\n"\nEOF\n)"\nrm -rf ~\n"', 'echo "`cat <<EOF\n"\nEOF\n`"\nrm -rf ~\n"']) {
      expect(seatbelt(script), script).not.toBeNull();
      expect(indirect(script), script).toBe(true);
    }
    // A plain `<<` in a double-quoted string is text.
    expect(seatbelt('echo "a << b"\nls')).toBeNull();
  });
});

describe('the /code-review shapes on #3120 (round 3, at 89223f53e)', () => {
  it('a runner is looked through any depth of wrappers and runners, and past options whose values it does not know', () => {
    for (const script of ['setsid stdbuf -oL rm -rf ~', 'xargs nice rm -rf ~', 'strace sudo rm -rf ~', 'setsid env rm -rf ~', 'setsid nohup rm -rf ~', 'setsid timeout 5 rm -rf ~', 'bwrap --bind / / rm -rf ~', 'bwrap --setenv A B rm -rf ~']) {
      expect(seatbelt(script), script).not.toBeNull();
    }
    expect(seatbelt('setsid grep -r x ~')).toBeNull();
    expect(seatbelt('setsid nice ls -la ~')).toBeNull();
  });

  it('`su`, `runuser` and `sg` hand a string to /bin/sh: the seatbelt reads it, the subjects never remember it', () => {
    for (const script of ["su -c 'rm -rf ~'", "su me -c 'rm -rf ~'", "su --command='rm -rf ~'", "runuser me -c 'rm -rf ~'", "sg wheel 'rm -rf ~'", 'runuser -u me -- rm -rf ~']) {
      expect(seatbelt(script), script).not.toBeNull();
      expect(indirect(script), script).toBe(true);
    }
    expect(seatbelt("su me -c 'ls ~'")).toBeNull();
    expect(seatbelt('sg wheel <<EOF\nrm -rf ~\nEOF')).toBe('unreadable_script');
  });

  it('`$\'…\'` text ends at a NUL, as bash cuts it', () => {
    expect(dequote("$'/x\\0'")).toBe('/x');
    expect(dequote("$'/x\\x00yy'z")).toBe('/xz');
    expect(seatbelt("rm -rf $'/\\0'")).toBe('delete_root');
    expect(seatbelt("rm -rf $'/Users/me\\0'")).toBe('delete_home');
    expect(seatbelt("rm -rf $'/\\c@'")).toBe('delete_root');
  });

  it('`\\c` before the closing quote keeps the backslash', () => {
    expect(dequote("$'\\c'/")).toBe('\\/');
  });

  it('every builtin that evaluates an array subscript or integer value is never remembered', () => {
    for (const script of ["declare 'a[$(rm x)]=1'", "typeset 'a[$(rm x)]=1'", "[[ 'a[$(rm x)]' -eq 1 ]]", "f(){ local -i y=x; }; x='a[$(rm x)]'; f", "declare -i y; x='a[$(rm x)]'; y=x", "x='a[$(rm x)]'; read 'b[x]' <<< 1"]) {
      expect(indirect(script), script).toBe(true);
    }
    expect(shellCommandWords('read -r line')).toEqual(['read']);
    expect(shellCommandWords("echo '[x]'")).toEqual(['echo']);
  });

  it('an unquoted body may hold `${NAME}` and a literal `$` and still be remembered', () => {
    expect(shellCommandWords('cat <<EOF\ncost ${HOME} $ 5 and $1\nEOF')).toEqual(['cat']);
    for (const script of ['cat <<EOF\n${x:-$(rm x)}\nEOF', 'cat <<EOF\n${!x}\nEOF', 'cat <<EOF\n${a[x]}\nEOF', 'cat <<EOF\n$"x"\nEOF']) {
      expect(indirect(script), script).toBe(true);
    }
  });
});

describe('the re-review at bdb8e938a and CodeRabbit on #3120', () => {
  it('a here-document delimiter only a joined line matches is unreadable: bash and zsh close there, dash reads on', () => {
    const script = 'cat <<EOF\nEO\\\nF\necho "\nEOF\nrm -rf ~\necho "';
    expect(seatbelt(script)).not.toBeNull();
    expect(indirect(script)).toBe(true);
    // A physical delimiter line after a continued line closes the body in no shell.
    expect(shellCommandWords('cat <<EOF\nfoo\\\nEOF\nEOF\nls')).toEqual(['cat', 'ls']);
  });

  it('`su -c\'S\'` and other glued values are read', () => {
    for (const script of ["su -c'nice rm -rf ~'", "su -c'strace rm -rf ~'", "runuser me -c'command rm -rf ~'", "su -c'rm -rf ~'", "su -lc'rm -rf ~'", "su --session-command='rm -rf ~'", "runuser me -c'rm -rf ~'"]) {
      expect(seatbelt(script), script).not.toBeNull();
    }
    // The argv value is read as it is: its own quotes still pair up.
    expect(alwaysAskCommand({ cmd: 'su', args: ['-c', "printf '%s' \"it's fine\""], cwd: '/p' }, { homedir: HOME })).toBeNull();
  });

  it('the runner scan goes on when a wrapper name was only an option value, and a long runner chain asks', () => {
    expect(seatbelt('bwrap --unshare-uts --hostname timeout --bind / / rm -rf ~')).toBe('delete_home');
    expect(seatbelt(`${'setsid '.repeat(5000)}ls`)).toBe('unreadable_script');
    expect(seatbelt('setsid setsid ls')).toBeNull();
  });

  it('only a pipe feeds a here-document forward; `&&`, `||` and `&` only sequence', () => {
    for (const op of ['&&', '||', '&']) {
      expect(seatbelt(`cat <<EOF ${op}\nbody\nEOF\nsh -c 'printf ok'`), op).toBeNull();
    }
    for (const op of ['|', '|&']) {
      expect(seatbelt(`cat <<EOF ${op}\nbody\nEOF\nsh`), op).toBe('unreadable_script');
    }
  });

  it('only the variable-name operands of `printf` and `read` are checked for a subscript', () => {
    expect(shellCommandWords("printf '[%s]\\n' ready")).toEqual(['printf']);
    expect(shellCommandWords("read -r -p '[y/n] ' answer")).toEqual(['read']);
    for (const script of ["printf -v 'a[$(rm x)]' %s y", "printf -v'a[x]' %s y", "read -a 'b[x]'", "read -p '> ' 'b[x]'", "read -rp'> ' 'b[x]'"]) {
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a long double-quoted argument full of `<<` reads in linear time', () => {
    const script = `echo "${'a << b '.repeat(20000)}"\nls`;
    const started = performance.now();
    expect(shellCommandWords(script)).toEqual(['echo', 'ls']);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('CodeRabbit on #3120 after the LEN-40 merge', () => {
  it('a double-quoted here-document delimiter keeps an escaped quote (`<<"E\\"F"` ends at `E"F`)', () => {
    expect(shellCommandWords('cat <<"E\\"F"\nbody\nE"F\nls')).toEqual(['cat', 'ls']);
    expect(seatbelt('cat <<"E\\"F"\nx\nE"F\nrm -rf ~')).toBe('delete_home');
    expect(seatbelt('cat <<"EOF\nrm -rf ~')).toBe('unreadable_script');
  });

  it('only a builtin operand that names a variable can change program lookup', () => {
    expect(shellCommandWords('echo PATH=/tmp')).toEqual(['echo']);
    for (const script of ['export PATH=/tmp; ls', 'read PATH; ls', 'printf -v PATH %s /tmp; ls', 'unset PATH; ls']) {
      expect(indirect(script), script).toBe(true);
    }
  });

  it('a runner handed many deleter words reads a bounded number of them, then asks', () => {
    const many = `xargs printf %s ${'rm '.repeat(8192)}`;
    const started = performance.now();
    expect(seatbelt(many)).toBe('unreadable_script');
    expect(performance.now() - started).toBeLessThan(1000);
    expect(seatbelt('xargs printf %s rm rm')).toBeNull();
    expect(seatbelt('setsid rm x rm -rf ~')).toBe('delete_home');
  });
});

// ---- the cross-consumer property --------------------------------------------

/** mulberry32: a small seeded generator, so a failure names a script that reproduces. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PREFIXES = ['', '', '', 'if ', 'then ', '! ', '{ ', '( ', 'X=1 ', 'env ', 'env FOO=1 ', 'env -u FOO ', 'env -i ', 'nice ', 'nice -n 5 ', 'nice -5 ', 'timeout 5 ', 'timeout -s KILL 5 ', 'time ', 'time -p ', 'command ', 'nohup ', 'builtin ', '\\env ', 'sudo ', 'sudo -u root ', 'exec ', 'xargs ', 'stdbuf -oL ', 'PATH=/x '];
const CORES = ['rm -rf ~', 'rm -rf /', 'rm -rf "$HOME"', 'rm -r ~/*', 'find ~ -delete', 'rsync -a --delete /empty/ ~', 'cd ~ && rm -rf .', 'ls', 'git status', 'echo hi', 'cat x', '/bin/rm -rf ~', 'RM -rf ~', "r''m -rf ~", 'grep -r x .', 'nosuchtool a'];
const SUFFIXES = ['', '', '', ' > out.txt 2>&1', '; fi', ' }', ')', ' # done', " # it's", ' <<<word', ' &'];
const EXTRAS = ['', '', "echo 'a; b'", 'echo "$(date)"', 'echo `date`', 'echo $((1 << 2))', "cat <<'EOF'\nIt's $(here)\nEOF", 'cat <<EOF\nplain\nEOF', "fish -c 'ls'", "sh -c 'rm -rf ~'", "bash -c 'ls'", 'bash <<EOF\nls\nEOF', "echo 'unclosed", 'eval ls', 'source x.sh', 'xargs -I{} {}', 'nice ls sh -c "\'"', 'env ls bash -c "rm -rf ~"', 'pwsh -c "Remove-Item -Recurse ~"'];
const JOINS = ['; ', ' && ', ' || ', ' | ', '\n', ' & '];
const DELETERS = new Set(['rm', 'find', 'rsync']);

function pick<T>(next: () => number, from: readonly T[]): T {
  return from[Math.floor(next() * from.length)] as T;
}

function composeScript(next: () => number): string {
  const parts: string[] = [];
  const count = 1 + Math.floor(next() * 3);
  for (let i = 0; i < count; i += 1) parts.push(next() < 0.25 ? pick(next, EXTRAS) : `${pick(next, PREFIXES)}${pick(next, CORES)}${pick(next, SUFFIXES)}`);
  let script = parts.filter((part) => part.length > 0).map((part, i) => (i === 0 ? part : `${pick(next, JOINS)}${part}`)).join('');
  // Sometimes the whole script is nested one shell deeper, quoted the way agents quote it.
  if (next() < 0.15) script = `sh -c '${script.replace(/'/g, "'\\''")}'`;
  return script;
}

describe('cross-consumer property — the seatbelt and the subjects never disagree in the direction that matters', () => {
  const scripts = Array.from({ length: 3000 }, (_, i) => composeScript(random(0x5eed + i)));

  it('whatever the seatbelt sees deleting, a program approval cannot cover unless it names the deleter', () => {
    for (const script of scripts) {
      const reason = seatbelt(script);
      if (reason !== 'delete_home' && reason !== 'delete_root') continue;
      const programs = shellCommandWords(script);
      // `null`: indirect, or no program pins it (at most its exact line is remembered).
      if (programs !== null) expect(programs.some((name) => DELETERS.has(name)), script).toBe(true);
    }
  });

  it('whatever the subjects call direct, the seatbelt can read (never unreadable_script)', () => {
    for (const script of scripts) {
      if (indirect(script)) continue;
      expect(seatbelt(script), script).not.toBe('unreadable_script');
    }
  });

  it('the generator reaches every verdict on both sides, so neither property holds vacuously', () => {
    const reasons = new Set(scripts.map((script) => seatbelt(script)));
    expect([...reasons].sort()).toEqual(['delete_home', 'delete_root', 'unreadable_script', null].sort());
    expect(scripts.some((script) => indirect(script))).toBe(true);
    expect(scripts.some((script) => shellCommandWords(script) !== null)).toBe(true);
  });
});
