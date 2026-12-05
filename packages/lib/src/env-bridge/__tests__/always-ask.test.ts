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
    expect([...ALWAYS_ASK_COMMAND_REASONS]).toEqual(['delete_home', 'delete_root']);
    expect(describeAlwaysAskCommand('delete_home')).toContain('home folder');
    expect(describeAlwaysAskCommand('delete_root')).toContain('top of the disk');
  });
});
