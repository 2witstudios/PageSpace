/**
 * LEN-9 — the always-ask list: a small, closed seatbelt that applies in every
 * level. It catches the two worst accidents (deleting the owner's home folder
 * or the top of the disk, and writing into a credential folder); it is not a
 * boundary and these rows do not pretend it is one.
 */
import { describe, expect, it } from 'vitest';
import { ALWAYS_ASK_COMMAND_REASONS, alwaysAskCommand, describeAlwaysAskCommand } from '../always-ask';
import { classifyWrite } from '../classify-write';

const HOME = '/Users/me';
const deps = { homedir: HOME };

describe('alwaysAskCommand — deleting the home folder or the top of the disk', () => {
  it.each([
    ['rm -rf ~', ['rm', '-rf', '~']],
    ['rm -r ~/', ['rm', '-r', '~/']],
    ['rm -rf ~/*', ['rm', '-rf', '~/*']],
    ['rm -rf $HOME', ['rm', '-rf', '$HOME']],
    ['rm -rf "${HOME}"', ['rm', '-rf', '"${HOME}"']],
    ['rm -rf /', ['rm', '-rf', '/']],
    ['rm -rf /*', ['rm', '-rf', '/*']],
    ['rm --recursive --force /', ['rm', '--recursive', '--force', '/']],
    ['rm -fr /', ['rm', '-fr', '/']],
    ['sudo rm -rf /', ['sudo', 'rm', '-rf', '/']],
    ['env X=1 rm -Rf /', ['env', 'X=1', 'rm', '-Rf', '/']],
  ])('recognizes %j as deleting home or root', (label, argv) => {
    expect(alwaysAskCommand({ cmd: argv[0]!, args: argv.slice(1), cwd: '/p' }, deps), label).toBe(argv.includes('~') || argv.includes('~/*') || argv.includes('$HOME') || argv.includes('"${HOME}"') || argv.includes('~/') ? 'delete_home' : 'delete_root');
  });

  it('recognizes the literal home directory path', () => {
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', HOME], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', `${HOME}/`], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', `${HOME}/*`], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('recognizes the same command inside the shell scripts agents actually send', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf ~'], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: '/bin/bash', args: ['-c', 'cd /tmp && sudo rm -rf /'], cwd: '/p' }, deps)).toBe('delete_root');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-lc', 'echo hi; rm -rf "$HOME"'], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('recognizes deleting the current folder when that folder is home or the top of the disk', () => {
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '.'], cwd: HOME }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf ./'], cwd: '/' }, deps)).toBe('delete_root');
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '.'], cwd: '/p' }, deps)).toBeNull();
  });

  it.each([
    ['a build folder inside the project', 'rm -rf build'],
    ['a relative path that only looks like home', 'rm -rf ./home'],
    ['a file without the recursive flag', 'rm -f /etc/hosts'],
    ['a subfolder of the disk root', 'rm -rf /tmp/x'],
    ['a subfolder of home', 'rm -rf ~/projects/x'],
    ['a variable it cannot resolve', 'rm -rf $X'],
    ['a command that merely prints the text', 'echo "rm -rf /"'],
    ['the text as data in an unrelated program', 'printf "%s" "rm -rf ~"'],
  ])('does NOT trigger for %s', (_label, script) => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', script], cwd: HOME }, deps)).toBeNull();
  });

  it('a plain program that is not a deleter never triggers', () => {
    expect(alwaysAskCommand({ cmd: 'git', args: ['status'], cwd: HOME }, deps)).toBeNull();
    expect(alwaysAskCommand({ cmd: '/usr/bin/rm', args: ['-r', 'dist'], cwd: HOME }, deps)).toBeNull();
  });

  it('recognizes the Windows shapes of the same accident', () => {
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force $HOME'], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'pwsh', args: ['-c', 'cd x; rm -r -fo C:\\'], cwd: '/p' }, deps)).toBe('delete_root');
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q C:\\'], cwd: '/p' }, deps)).toBe('delete_root');
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q %USERPROFILE%'], cwd: '/p' }, deps)).toBe('delete_home');
    // Ordinary Windows work is not touched.
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force .\\build'], cwd: '/p' }, deps)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q build'], cwd: '/p' }, deps)).toBeNull();
  });

  it('is not decided when no home directory is known: nothing is guessed', () => {
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', HOME], cwd: '/p' }, { homedir: null })).toBeNull();
    // The top of the disk does not depend on the home directory.
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '/'], cwd: '/p' }, { homedir: null })).toBe('delete_root');
  });
});

describe('alwaysAskCommand — the shapes a review found the seatbelt missed (ADR 0011 says it covers a wrapper and a shell script)', () => {
  const ROOT = `${HOME}/proj`;
  const ask = (cmd: string, args: string[], cwd: string = ROOT) => alwaysAskCommand({ cmd, args, cwd }, deps);

  it.each<[string, string, string[], string]>([
    // A wrapper option that takes a value put the deleter one word further than the grammar looked.
    ['sudo -u root rm -rf /', 'sudo', ['-u', 'root', 'rm', '-rf', '/'], 'delete_root'],
    ['sudo --user=root rm -rf /', 'sudo', ['--user=root', 'rm', '-rf', '/'], 'delete_root'],
    ['env -u X rm -rf ~', 'env', ['-u', 'X', 'rm', '-rf', '~'], 'delete_home'],
    ['timeout --signal=KILL 5s rm -rf ~', 'timeout', ['--signal=KILL', '5s', 'rm', '-rf', '~'], 'delete_home'],
    // The shell's script, wherever its options put it.
    ['sh -c "rm -rf ~" sh', 'sh', ['-c', 'rm -rf ~', 'sh'], 'delete_home'],
    ['bash -c "rm -rf ~" --', 'bash', ['-c', 'rm -rf ~', '--'], 'delete_home'],
    ['bash -xc "rm -rf ~"', 'bash', ['-xc', 'rm -rf ~'], 'delete_home'],
    ['bash -o pipefail -c "rm -rf ~"', 'bash', ['-o', 'pipefail', '-c', 'rm -rf ~'], 'delete_home'],
    ['zsh -c "rm -rf ~"', 'zsh', ['-c', 'rm -rf ~'], 'delete_home'],
    ['fish -c "rm -rf ~"', 'fish', ['-c', 'rm -rf ~'], 'delete_home'],
    // The folder a later command acts in is wherever an earlier `cd` left it.
    ['bash -c "cd ~ && rm -rf ."', 'bash', ['-c', 'cd ~ && rm -rf .'], 'delete_home'],
    // The deleter regardless of case: on macOS and Windows `RM` runs `rm`.
    ['RM -rf ~', 'RM', ['-rf', '~'], 'delete_home'],
    // Targets as the paths they name.
    ['/bin/rm -rf $HOME/', '/bin/rm', ['-rf', '$HOME/'], 'delete_home'],
    ['rm -rf ~/./', 'rm', ['-rf', '~/./'], 'delete_home'],
    ['rm -rf ~/.', 'rm', ['-rf', '~/.'], 'delete_home'],
    ['rm -rf //', 'rm', ['-rf', '//'], 'delete_root'],
    // Two other ways a sentence empties a folder.
    ['find /Users/me -delete', 'find', ['/Users/me', '-delete'], 'delete_home'],
    ['sudo find ~ -delete', 'sudo', ['find', '~', '-delete'], 'delete_home'],
    ['rsync -a --delete /tmp/empty/ /Users/me', 'rsync', ['-a', '--delete', '/tmp/empty/', '/Users/me'], 'delete_home'],
  ])('recognizes %s', (_label, cmd, args, reason) => {
    expect(ask(cmd, args)).toBe(reason);
  });

  it('a target is read against the folder the command runs in', () => {
    expect(ask('rm', ['-rf', '..'], `${HOME}/proj`)).toBe('delete_home');
    expect(ask('rm', ['-rf', '*'], '/')).toBe('delete_root');
    expect(ask('rm', ['-rf', '..'], '/tmp/a/b')).toBeNull();
  });

  it.each<[string, string, string[]]>([
    ['rm -rf build', 'rm', ['-rf', 'build']],
    ['rm -f /etc/hosts', 'rm', ['-f', '/etc/hosts']],
    ['echo rm -rf ~ (not a deletion)', 'echo', ['rm', '-rf', '~']],
    ['git rm -r --cached .', 'git', ['rm', '-r', '--cached', '.']],
    ['sudo ls -la ~', 'sudo', ['ls', '-la', '~']],
    ['find . -name rm -type f', 'find', ['.', '-name', 'rm', '-type', 'f']],
    ['find build -name "*.o" -delete', 'find', ['build', '-name', '*.o', '-delete']],
    ['rsync -a --delete src/ build/', 'rsync', ['-a', '--delete', 'src/', 'build/']],
    ['bash /tmp/script.sh (no -c: there is nothing on the command line to read)', 'bash', ['/tmp/script.sh']],
    ['sh -c "cd /tmp && rm -rf ."', 'sh', ['-c', 'cd /tmp && rm -rf .']],
  ])('a seatbelt that cried wolf would be switched off: %s stays quiet', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBeNull();
  });

  it('and it does not pretend to see what is not there: `xargs rm -rf` names no target on the command line', () => {
    expect(ask('xargs', ['rm', '-rf'])).toBeNull();
  });
});

describe('LEN-22 — deleting the home folder spelled with $HOME, or reached by cd $HOME', () => {
  const ask = (cmd: string, args: string[], cwd: string = `${HOME}/proj`) => alwaysAskCommand({ cmd, args, cwd }, deps);

  it.each<[string, string, string[]]>([
    ['rm -rf $HOME/*', 'rm', ['-rf', '$HOME/*']],
    ['rm -rf ${HOME}/*', 'rm', ['-rf', '${HOME}/*']],
    ['bash -c \'rm -rf "$HOME"/*\'', 'bash', ['-c', 'rm -rf "$HOME"/*']],
    ['rm -rf $HOME/.', 'rm', ['-rf', '$HOME/.']],
    ["bash -c 'cd $HOME && rm -rf .'", 'bash', ['-c', 'cd $HOME && rm -rf .']],
    ['bash -c \'cd "$HOME" && rm -rf -- *\'', 'bash', ['-c', 'cd "$HOME" && rm -rf -- *']],
  ])('given %s, should ask', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBe('delete_home');
  });

  it.each<[string, string, string[]]>([
    ['rm -rf $HOME/projects/x', 'rm', ['-rf', '$HOME/projects/x']],
    ['rm -rf ${HOME}/build', 'rm', ['-rf', '${HOME}/build']],
    ['bash -c \'cd "$HOME/proj" && rm -rf build\'', 'bash', ['-c', 'cd "$HOME/proj" && rm -rf build']],
    ['bash -c \'cd $HOME && rm -rf ./tmp\'', 'bash', ['-c', 'cd $HOME && rm -rf ./tmp']],
  ])('given an ordinary subfolder of home (%s), should not ask', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBeNull();
  });
});

describe('LEN-23 — through sudo, env, an absolute shell path or a nested shell script', () => {
  const ask = (cmd: string, args: string[], cwd: string = `${HOME}/proj`) => alwaysAskCommand({ cmd, args, cwd }, deps);
  /** `sh -c '<script>'` with the script single-quoted the way a shell would need it. */
  const nest = (script: string): string => `sh -c '${script.replace(/'/g, `'\\''`)}'`;

  it.each<[string, string, string[]]>([
    ["sudo sh -c 'rm -rf ~'", 'sudo', ['sh', '-c', 'rm -rf ~']],
    ["sudo -u root bash -c 'rm -rf ~'", 'sudo', ['-u', 'root', 'bash', '-c', 'rm -rf ~']],
    ["/usr/bin/env bash -c 'rm -rf ~'", '/usr/bin/env', ['bash', '-c', 'rm -rf ~']],
    ['bash -c \'bash -c "rm -rf ~"\'', 'bash', ['-c', 'bash -c "rm -rf ~"']],
    ['sh -c \'sudo bash -c "rm -rf ~"\'', 'sh', ['-c', 'sudo bash -c "rm -rf ~"']],
    ["env -i PATH=/bin X=1 /bin/sh -c 'rm -rf ~'", 'env', ['-i', 'PATH=/bin', 'X=1', '/bin/sh', '-c', 'rm -rf ~']],
    ["nice -n 5 nohup /usr/bin/bash -c 'rm -rf ~'", 'nice', ['-n', '5', 'nohup', '/usr/bin/bash', '-c', 'rm -rf ~']],
    ["command exec zsh -c 'rm -rf ~'", 'command', ['exec', 'zsh', '-c', 'rm -rf ~']],
    ["time -p dash -c 'rm -rf ~'", 'time', ['-p', 'dash', '-c', 'rm -rf ~']],
    ["sudo -E -g wheel /bin/zsh -lc 'rm -rf ~'", 'sudo', ['-E', '-g', 'wheel', '/bin/zsh', '-lc', 'rm -rf ~']],
    ['three scripts deep', 'sh', ['-c', nest(nest('rm -rf ~'))]],
  ])('given %s, should ask', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBe('delete_home');
  });

  it('given a script nested deeper than it reads, should ask (fail closed), not pass', () => {
    let script = 'echo hi';
    for (let level = 0; level < 10; level += 1) script = nest(script);
    expect(ask('sh', ['-c', script])).toBe('unreadable_script');
  });

  it('given a nested script that cannot be parsed, should ask (fail closed), not pass', () => {
    expect(ask('bash', ['-c', `sh -c "rm -rf ~`])).toBe('unreadable_script');
    expect(ask('sudo', ['bash', '-c', `echo "unterminated`])).toBe('unreadable_script');
  });

  it.each<[string, string, string[]]>([
    ["sudo sh -c 'rm -rf build'", 'sudo', ['sh', '-c', 'rm -rf build']],
    ['bash -c \'bash -c "ls ~"\'', 'bash', ['-c', 'bash -c "ls ~"']],
    ["/usr/bin/env bash -c 'echo rm -rf ~'", '/usr/bin/env', ['bash', '-c', 'echo rm -rf ~']],
    ['sudo -u root ls ~', 'sudo', ['-u', 'root', 'ls', '~']],
  ])('given ordinary work through the same wrappers (%s), should not ask', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBeNull();
  });

  it('every reason can be said in plain words', () => {
    expect(describeAlwaysAskCommand('unreadable_script')).toMatch(/could not read/);
  });
});

describe('LEN-24 — Windows paths', () => {
  const WIN = { homedir: 'C:\\Users\\me' };

  it('given a full path to cmd.exe, should still read its /c command', () => {
    expect(alwaysAskCommand({ cmd: 'C:\\Windows\\System32\\cmd.exe', args: ['/c', 'rd', '/s', '/q', 'C:\\'], cwd: '/c/Users/me' }, WIN)).toBe('delete_root');
    expect(alwaysAskCommand({ cmd: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force C:\\'], cwd: '/c/Users/me' }, WIN)).toBe('delete_root');
  });

  it('given the home folder spelled as its path, should ask in PowerShell and cmd', () => {
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force C:\\Users\\me'], cwd: '/c/Users/me' }, WIN)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'pwsh', args: ['-c', "Remove-Item -Recurse -Force 'c:\\users\\me\\'"], cwd: '/c/Users/me' }, WIN)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'pwsh', args: ['-c', 'Remove-Item -Recurse -Force -Path C:\\Users\\me\\*'], cwd: '/c/Users/me' }, WIN)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q C:\\Users\\me'], cwd: '/c/Users/me' }, WIN)).toBe('delete_home');
    // The daemon hands the core its home folder in bridge form (`/c/Users/me`).
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force C:\\Users\\me'], cwd: '/c/Users/me' }, { homedir: '/c/Users/me' })).toBe('delete_home');
  });

  it('given a subfolder of the Windows home folder, should not ask', () => {
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', 'Remove-Item -Recurse -Force C:\\Users\\me\\proj\\build'], cwd: '/c/Users/me' }, WIN)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q C:\\Users\\me\\proj'], cwd: '/c/Users/me' }, WIN)).toBeNull();
  });
});

describe('the credential-folder seatbelt on file writes', () => {
  it.each(['.ssh/authorized_keys', '.ssh/id_ed25519', '.gnupg/secring.gpg', '.aws/credentials', '.kube/config', '.docker/config.json', '.netrc', '.pgpass'])(
    'a write into %s of the home folder asks',
    (relative) => {
      expect(classifyWrite({ path: `${HOME}/${relative}`, mode: null, homedir: HOME })).toEqual({ sensitive: true, reason: 'credential_folder' });
    },
  );

  it('does not ask for a same-named folder inside a project', () => {
    expect(classifyWrite({ path: '/p/proj/.ssh/known_hosts', mode: null, homedir: HOME })).toEqual({ sensitive: false });
    expect(classifyWrite({ path: `${HOME}/projects/.aws/x`, mode: null, homedir: HOME })).toEqual({ sensitive: false });
  });

  it('is not decided when no home directory is known', () => {
    expect(classifyWrite({ path: `${HOME}/.ssh/authorized_keys`, mode: null })).toEqual({ sensitive: false });
  });

  it('the list is small and closed, and every reason can be said in plain words', () => {
    expect([...ALWAYS_ASK_COMMAND_REASONS]).toEqual(['delete_home', 'delete_root', 'unreadable_script']);
    expect(describeAlwaysAskCommand('delete_home')).toContain('home folder');
    expect(describeAlwaysAskCommand('delete_root')).toContain('top of the disk');
  });
});

describe('review — shell comments do not open quotes', () => {
  it('given a comment with an apostrophe before a valid command, should read the script, not call it unreadable', () => {
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', "# don't rebuild dependencies\nnpm test"], cwd: '/p' }, deps)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "npm test # it's fine\necho ok"], cwd: '/p' }, deps)).toBeNull();
  });

  it('given a comment before a dangerous command, should still ask about the command on the next line', () => {
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', "# don't panic\nrm -rf ~"], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a # inside a word or a quoted string, should leave it alone', () => {
    // Inside a word `#` is not a comment: the quote after it is real and never closes.
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "echo a#b'c"], cwd: '/p' }, deps)).toBe('unreadable_script');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'echo "# not a comment"; rm -rf ~'], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf ${HOME}#x; rm -rf ~'], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a real unmatched quote outside a comment, should still ask', () => {
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', "# fine\necho 'oops"], cwd: '/p' }, deps)).toBe('unreadable_script');
  });
});

describe('review — quoted Windows home paths with spaces', () => {
  const SPACED = { homedir: 'C:\\Users\\Jane Doe' };

  it('given a quoted PowerShell home path with a space, should ask', () => {
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', "Remove-Item -Recurse -Force 'C:\\Users\\Jane Doe'"], cwd: '/c/Users/Jane Doe' }, SPACED)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'pwsh', args: ['-c', 'Remove-Item -Recurse -Force "C:\\Users\\Jane Doe\\*"'], cwd: '/c/Users/Jane Doe' }, SPACED)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'pwsh', args: ['-c', "Remove-Item -Recurse -Force 'C:\\Users\\Jane Doe'"], cwd: '/c/Users/Jane Doe' }, { homedir: '/c/Users/Jane Doe' })).toBe('delete_home');
  });

  it('given a quoted cmd.exe home path with a space, should ask — in one /c string or as separate argv words', () => {
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q "C:\\Users\\Jane Doe"'], cwd: '/c/Users/Jane Doe' }, SPACED)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd', '/s', '/q', 'C:\\Users\\Jane Doe'], cwd: '/c/Users/Jane Doe' }, SPACED)).toBe('delete_home');
  });

  it('given a quoted subfolder of a home with a space, should not ask', () => {
    expect(alwaysAskCommand({ cmd: 'powershell.exe', args: ['-Command', "Remove-Item -Recurse -Force 'C:\\Users\\Jane Doe\\proj\\build'"], cwd: '/c/Users/Jane Doe' }, SPACED)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q "C:\\Users\\Jane Doe\\proj"'], cwd: '/c/Users/Jane Doe' }, SPACED)).toBeNull();
    // The words of the split path are not the home either: `C:\Users\Jane` is someone else's folder.
    expect(alwaysAskCommand({ cmd: 'cmd.exe', args: ['/c', 'rd /s /q "C:\\Users\\Jane Doe\\proj"'], cwd: '/c/Users/Jane Doe' }, { homedir: 'C:\\Users\\Jane' })).toBeNull();
  });
});

describe('review — a home reached through a link is recognized in both spellings', () => {
  const LINKED = { homedir: '/home/me', homeAliases: ['/var/home/me'] };

  it('given the configured spelling in a script, should ask', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf /home/me/*'], cwd: '/p' }, LINKED)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '/home/me'], cwd: '/p' }, LINKED)).toBe('delete_home');
  });

  it('given the real spelling, should ask too', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf /var/home/me/*'], cwd: '/p' }, LINKED)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'cd /var/home/me && rm -rf .'], cwd: '/p' }, LINKED)).toBe('delete_home');
  });

  it('given a subfolder in either spelling, should not ask', () => {
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '/home/me/proj'], cwd: '/p' }, LINKED)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'rm', args: ['-rf', '/var/home/me/proj'], cwd: '/p' }, LINKED)).toBeNull();
  });
});

describe('review — a deleter word is an argument unless it is the command the wrapper runs', () => {
  const ask = (cmd: string, args: string[]) => alwaysAskCommand({ cmd, args, cwd: `${HOME}/proj` }, deps);

  it.each<[string, string, string[]]>([
    ['sudo echo rm -rf ~', 'sudo', ['echo', 'rm', '-rf', '~']],
    ['timeout 5 echo rm -r ~', 'timeout', ['5', 'echo', 'rm', '-r', '~']],
    ['sudo grep rm -r ~', 'sudo', ['grep', 'rm', '-r', '~']],
    ['nice -n 5 echo find ~ -delete', 'nice', ['-n', '5', 'echo', 'find', '~', '-delete']],
    ["find ~ -name '*.log' -delete", 'find', ['~', '-name', '*.log', '-delete']],
    ['find ~ -type f -mtime +30 -delete', 'find', ['~', '-type', 'f', '-mtime', '+30', '-delete']],
    ['find / -name core -delete', 'find', ['/', '-name', 'core', '-delete']],
  ])('given %s, should not ask', (_label, cmd, args) => {
    expect(ask(cmd, args)).toBeNull();
  });

  it.each<[string, string, string[], string]>([
    ['timeout 5 rm -rf ~', 'timeout', ['5', 'rm', '-rf', '~'], 'delete_home'],
    ['sudo -u root rm -rf ~', 'sudo', ['-u', 'root', 'rm', '-rf', '~'], 'delete_home'],
    ['nice -n 5 rm -rf /', 'nice', ['-n', '5', 'rm', '-rf', '/'], 'delete_root'],
    ['find ~ -delete', 'find', ['~', '-delete'], 'delete_home'],
    ['find ~ -mindepth 1 -delete', 'find', ['~', '-mindepth', '1', '-delete'], 'delete_home'],
    ['find -L ~ -xdev -delete', 'find', ['-L', '~', '-xdev', '-delete'], 'delete_home'],
    ['sudo find / -mindepth 1 -delete', 'sudo', ['find', '/', '-mindepth', '1', '-delete'], 'delete_root'],
  ])('given %s, should still ask', (_label, cmd, args, reason) => {
    expect(ask(cmd, args)).toBe(reason);
  });
});

describe('re-review — env -S, timeout --, find tests that match everything', () => {
  it.each<[string, string, string[]]>([
    ['env -S with the deletion as its string', 'env', ['-S', 'rm -rf ~']],
    ['env --split-string', 'env', ['--split-string', 'rm -rf ~']],
    ['env --split-string=', 'env', ['--split-string=rm -rf ~']],
    ['env -S glued', 'env', ['-Srm -rf ~']],
    ['env -S inside a script', 'sh', ['-c', "env -S 'rm -rf ~'"]],
    ['timeout -- DURATION rm', 'timeout', ['--', '5s', 'rm', '-rf', HOME]],
    ['timeout -- DURATION rm, in a script', 'sh', ['-c', `timeout -- 5s rm -rf ${HOME}`]],
    ['find home -true -delete', 'find', [HOME, '-true', '-delete']],
    ["find home -name '*' -delete", 'sh', ['-c', "find ~ -name '*' -delete"]],
    ['find home -print -delete', 'find', [HOME, '-print', '-delete']],
  ])('given %s, should ask', (_label, cmd, args) => {
    expect(alwaysAskCommand({ cmd, args, cwd: '/p' }, deps)).toBe('delete_home');
  });

  it.each<[string, string, string[]]>([
    ['timeout -- DURATION echo', 'timeout', ['--', '5s', 'echo', 'rm', '-rf', HOME]],
    ['env -S with a harmless string', 'env', ['-S', 'echo hi']],
    ["find home -name '*.log' -delete", 'sh', ['-c', "find ~ -name '*.log' -delete"]],
  ])('given %s, should stay quiet', (_label, cmd, args) => {
    expect(alwaysAskCommand({ cmd, args, cwd: '/p' }, deps)).toBeNull();
  });
});

describe('re-review — here-documents are data, not quoting', () => {
  it('given a heredoc whose body has an apostrophe, should read the script, not call it unreadable', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "cat > notes.md <<'EOF'\nIt's done\nEOF"], cwd: '/p' }, deps)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', "cat <<-EOF > a.txt\n\tdon't\n\tEOF\ngit add a.txt"], cwd: '/p' }, deps)).toBeNull();
  });

  it('given a heredoc that is only text, a deletion written in it is not a command', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'cat > README <<EOF\nrm -rf ~\nEOF'], cwd: '/p' }, deps)).toBeNull();
  });

  it('given a command after the heredoc, should still read it', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "cat > notes.md <<'EOF'\nIt's done\nEOF\nrm -rf ~"], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it.each([
    'bash <<EOF\nrm -rf ~\nEOF',
    "cat <<'EOF' | sh\nrm -rf ~\nEOF",
    'sudo bash <<EOF\nrm -rf ~\nEOF',
  ])('given a heredoc fed to a shell (%j), should ask — the body is a script it does not follow', (script) => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', script], cwd: '/p' }, deps)).toBe('unreadable_script');
  });

  it.each([
    'x=$((1<<2))\nrm -rf ~',
    'x=$(( 1 << 2 ))\nrm -rf ~',
  ])('given an arithmetic shift (%j), should not take it for a here-document — the next line is still read', (script) => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', script], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a here-document whose delimiter line never comes, should ask (unreadable), not skip the rest', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'cat > a <<EOF\nrm -rf ~'], cwd: '/p' }, deps)).toBe('unreadable_script');
  });

  it('given a here-document inside a subshell or a command substitution, should still treat it as one (an apostrophe in it is text)', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "(cat <<EOF\nit's\nEOF\n)\nrm -rf ~\n: \\'"], cwd: '/p' }, deps)).toBe('delete_home');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "x=$(cat <<EOF\nit's\nEOF\n)\nrm -rf ~"], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a here-string (<<<), should read it as one operator, not a here-document waiting for a delimiter', () => {
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', 'cat <<< hello\nprintf done'], cwd: '/p' }, deps)).toBeNull();
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', 'cat <<< hello\nrm -rf ~'], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it.each(["bash <<< 'rm -rf ~'", "cat <<< 'rm -rf ~' | sh"])('given a here-string fed to a shell (%j), should ask — it is a script this does not follow', (script) => {
    expect(alwaysAskCommand({ cmd: 'bash', args: ['-c', script], cwd: '/p' }, deps)).toBe('unreadable_script');
  });
});

describe('re-review — env -S runs its split words WITH the operands after them', () => {
  it.each<[string, string, string[]]>([
    ['env -S with the target as a trailing operand', 'env', ['-S', 'rm -rf', HOME]],
    ['env -S with ~ as a trailing operand, in a script', 'sh', ['-c', "env -S 'rm -rf' ~"]],
  ])('given %s, should ask', (_label, cmd, args) => {
    expect(alwaysAskCommand({ cmd, args, cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a trailing operand that is not a dangerous target, should stay quiet', () => {
    expect(alwaysAskCommand({ cmd: 'env', args: ['-S', 'rm -rf', 'build'], cwd: '/p' }, deps)).toBeNull();
  });
});

describe('re-review — (( that may be two subshells', () => {
  it('given `((cat <<EOF` whose line ends before the `))`, should ask (unreadable), not swallow what follows', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "((cat <<EOF\nit's\nEOF\n))\nrm -rf ~\n: \\'"], cwd: '/p' }, deps)).toBe('unreadable_script');
  });

  it('given a one-line $(( shift, should still read the next line', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'x=$((1<<2))\nrm -rf ~'], cwd: '/p' }, deps)).toBe('delete_home');
  });

  it('given a bare (( with << and any later line, should ask (unreadable) — in dash it is two subshells with a here-document', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', "((cat <<EOF))\nit's\nEOF\nrm -rf ~\n: \\'"], cwd: '/p' }, deps)).toBe('unreadable_script');
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', '((x<<=1))\nrm -rf ~'], cwd: '/p' }, deps)).toBe('unreadable_script');
  });

  it('given a bare (( shift on the last line, should read it (nothing follows to hide)', () => {
    expect(alwaysAskCommand({ cmd: 'sh', args: ['-c', 'rm -rf ~; ((x<<=1))'], cwd: '/p' }, deps)).toBe('delete_home');
  });
});
