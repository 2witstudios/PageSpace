import { describe, expect, it } from 'vitest';
import { enhancedPathDirs, gitForWindowsRoots, isWindowsScriptHost, NO_POSIX_SHELL_MESSAGE, resolveCommand, windowsApprovalArgv0, type CommandResolverDeps } from '../command-resolver.js';

function deps(files: Record<string, 'x' | 'f' | 'd'>, overrides: Partial<CommandResolverDeps> = {}): CommandResolverDeps {
  return {
    platform: 'darwin',
    env: { PATH: '/custom/bin', HOME: '/home/me' },
    isExecutableFile: (path) => files[path] === 'x',
    isDirectory: (path) => files[path] === 'd',
    listDir: (path) => Object.keys(files).filter((entry) => entry.startsWith(`${path}/`) && !entry.slice(path.length + 1).includes('/')).map((entry) => entry.slice(path.length + 1)),
    ...overrides,
  };
}

describe('command-resolver (lifted from apps/desktop command-resolver.ts; fs-only — it never spawns `which`)', () => {
  it('given an absolute command, should return it unchanged', () => {
    expect(resolveCommand('/usr/bin/env', deps({}))).toBe('/usr/bin/env');
  });

  it('given a bare command present in the enhanced PATH, should return its absolute path, preferring the well-known dirs over the inherited PATH order', () => {
    const d = deps({ '/opt/homebrew/bin/node': 'x', '/custom/bin/node': 'x' });
    expect(resolveCommand('node', d)).toBe('/opt/homebrew/bin/node');
  });

  it('given a bare command found only on the inherited PATH, should still find it', () => {
    expect(resolveCommand('tool', deps({ '/custom/bin/tool': 'x' }))).toBe('/custom/bin/tool');
  });

  it('given a command that exists but is not executable, or does not exist, should return null', () => {
    expect(resolveCommand('tool', deps({ '/custom/bin/tool': 'f' }))).toBeNull();
    expect(resolveCommand('missing', deps({}))).toBeNull();
  });

  it('given a relative path containing a separator, should return null — the runner resolves only bare names or absolute paths', () => {
    expect(resolveCommand('./run.sh', deps({}))).toBeNull();
  });

  it('should expand nvm / fnm version directories to their bin dirs', () => {
    const d = deps({
      '/home/me/.nvm/versions/node': 'd',
      '/home/me/.nvm/versions/node/v22.0.0': 'd',
      '/home/me/.nvm/versions/node/v22.0.0/bin': 'd',
      '/home/me/.fnm/node-versions': 'd',
      '/home/me/.fnm/node-versions/v20.0.0': 'd',
      '/home/me/.fnm/node-versions/v20.0.0/installation': 'd',
      '/home/me/.fnm/node-versions/v20.0.0/installation/bin': 'd',
    });
    const dirs = enhancedPathDirs(d);
    expect(dirs).toContain('/home/me/.nvm/versions/node/v22.0.0/bin');
    expect(dirs).toContain('/home/me/.fnm/node-versions/v20.0.0/installation/bin');
    expect(dirs[dirs.length - 1]).toBe('/custom/bin');
  });

  describe('F (win32)', () => {
    const win = (files: Record<string, 'x' | 'f' | 'd'>, env: Record<string, string> = {}) => deps(files, { platform: 'win32', env: { Path: 'C:\\tools', ProgramFiles: 'C:\\Program Files', ...env } });

    it('a bare name is probed with PATHEXT extensions (node → node.exe), joined with \\, Program Files\\nodejs first', () => {
      expect(resolveCommand('node', win({ 'C:\\Program Files\\nodejs\\node.exe': 'x' }, { PATHEXT: '.COM;.EXE;.BAT' }))).toBe('C:\\Program Files\\nodejs\\node.exe');
    });

    it('default extensions when PATHEXT is unset, and the inherited Path is read case-insensitively', () => {
      expect(resolveCommand('git', win({ 'C:\\tools\\git.cmd': 'x' }))).toBe('C:\\tools\\git.cmd');
    });

    it('NEVER matches the extensionless file: npm ships a POSIX `npx` script beside `npx.cmd`', () => {
      const d = win({ 'C:\\Program Files\\nodejs\\npx': 'x', 'C:\\Program Files\\nodejs\\npx.cmd': 'x' });
      expect(resolveCommand('npx', d)).toBe('C:\\Program Files\\nodejs\\npx.cmd');
      expect(resolveCommand('npx', win({ 'C:\\Program Files\\nodejs\\npx': 'x' }))).toBeNull();
    });

    it('a name that already carries a PATHEXT extension is tried as given', () => {
      expect(resolveCommand('git.exe', win({ 'C:\\tools\\git.exe': 'x' }))).toBe('C:\\tools\\git.exe');
    });

    it('PATHEXT order wins within a directory (.EXE before .CMD)', () => {
      expect(resolveCommand('tool', win({ 'C:\\tools\\tool.cmd': 'x', 'C:\\tools\\tool.exe': 'x' }))).toBe('C:\\tools\\tool.exe');
    });

    it('an absolute native command is returned as given; a bridge-form one (/c/…) is returned native; an untranslatable one is null', () => {
      expect(resolveCommand('C:\\tools\\x.exe', win({}))).toBe('C:\\tools\\x.exe');
      expect(resolveCommand('/c/tools/x.exe', win({}))).toBe('C:\\tools\\x.exe');
      expect(resolveCommand('/usr/bin/env', win({}))).toBeNull();
    });

    it('the enhanced PATH uses `;` and includes APPDATA\\npm and NVM_SYMLINK', () => {
      const dirs = enhancedPathDirs(win({}, { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', NVM_SYMLINK: 'C:\\nvm4w\\nodejs' }));
      expect(dirs).toEqual(['C:\\Program Files\\nodejs', 'C:\\nvm4w\\nodejs', 'C:\\Users\\me\\AppData\\Roaming\\npm', 'C:\\Program Files\\Git\\cmd', 'C:\\tools']);
    });

    it('isWindowsScriptHost: shells and script hosts by any spelling (case, extension, either separator) — never an ordinary program', () => {
      for (const host of ['C:\\Windows\\System32\\cmd.exe', 'CMD.EXE', 'powershell', 'C:/Program Files/PowerShell/7/pwsh.exe', 'C:\\Program Files\\Git\\bin\\bash.exe', 'sh.exe', 'wscript.exe', 'mshta.exe']) {
        expect(isWindowsScriptHost(host)).toBe(true);
      }
      for (const program of ['C:\\Program Files\\nodejs\\node.exe', 'C:\\tools\\git.exe', 'npx.cmd', 'bashful.exe', 'cmdlet-runner.exe']) {
        expect(isWindowsScriptHost(program)).toBe(false);
      }
    });

    it('Codex P1 on #3057: a command spelled the way Win32 REWRITES before launching it is refused at resolve time — trailing dot/space, a stream, a device', () => {
      const d = win({ 'C:\\Windows\\System32\\cmd.exe': 'x', 'C:\\tools\\tool.exe': 'x' });
      for (const alias of ['C:\\Windows\\System32\\cmd.exe.', 'C:\\Windows\\System32\\cmd.exe ', 'C:\\Windows\\System32\\powershell.exe.', 'C:\\Windows\\System32\\cmd.exe::$DATA', 'C:\\tools\\nul', 'cmd.exe.', 'cmd.exe ', 'cmd.exe::$DATA', '/c/Windows/System32/cmd.exe.']) {
        expect(resolveCommand(alias, d)).toBeNull();
      }
      expect(resolveCommand('C:\\Windows\\System32\\CMD.EXE', d)).toBe('C:\\Windows\\System32\\CMD.EXE');
    });

    it('the classifier compares the CANONICAL name, case-insensitively: cmd.exe., CMD.EXE, cmd.exe<space>, powershell.exe., cmd.exe::$DATA are all script hosts', () => {
      for (const alias of ['C:\\Windows\\System32\\cmd.exe.', 'C:\\Windows\\System32\\CMD.EXE', 'C:\\Windows\\System32\\cmd.exe ', 'C:\\Windows\\System32\\powershell.exe.', 'C:\\Windows\\System32\\cmd.exe::$DATA', 'cmd.exe. . ']) {
        expect(isWindowsScriptHost(alias)).toBe(true);
      }
    });

    it('windowsApprovalArgv0 classifies the REAL long name: an 8.3 alias of PowerShell gets no subject; an ordinary program gets its real path; an unreadable one gets none', () => {
      const real = (path: string) => ({ 'C:\\WINDOWS\\SYSTEM32\\WINDOW~1\\v1.0\\POWERS~1.EXE': 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'C:\\PROGRA~1\\Git\\cmd\\git.exe': 'C:\\Program Files\\Git\\cmd\\git.exe' })[path] ?? path;
      expect(windowsApprovalArgv0('C:\\WINDOWS\\SYSTEM32\\WINDOW~1\\v1.0\\POWERS~1.EXE', real)).toBeNull();
      expect(windowsApprovalArgv0('C:\\Windows\\System32\\cmd.exe', real)).toBeNull();
      expect(windowsApprovalArgv0('C:\\PROGRA~1\\Git\\cmd\\git.exe', real)).toBe('C:\\Program Files\\Git\\cmd\\git.exe');
      expect(windowsApprovalArgv0('C:\\tools\\gone.exe', () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })).toBeNull();
      expect(windowsApprovalArgv0(null, real)).toBeNull();
    });

    describe('Git for Windows shells (Codex P1 on #3057: the agent bash tool always sends `sh -c …`)', () => {
      it('Git\\cmd on PATH but NOT Git\\bin: sh and bash resolve to Git\\bin\\sh.exe / bash.exe, derived from the git.exe on PATH', () => {
        const d = win({ 'D:\\Tools\\Git\\cmd\\git.exe': 'x', 'D:\\Tools\\Git\\bin': 'd', 'D:\\Tools\\Git\\bin\\sh.exe': 'x', 'D:\\Tools\\Git\\bin\\bash.exe': 'x' }, { Path: 'C:\\Windows\\System32;D:\\Tools\\Git\\cmd' });
        expect(resolveCommand('sh', d)).toBe('D:\\Tools\\Git\\bin\\sh.exe');
        expect(resolveCommand('bash', d)).toBe('D:\\Tools\\Git\\bin\\bash.exe');
        expect(resolveCommand('SH.EXE', d)).toBe('D:\\Tools\\Git\\bin\\sh.exe');
      });

      it('Git\\bin and Git\\usr\\bin join the child PATH AFTER the inherited PATH, so Git\'s find/sort never shadow Windows\' own', () => {
        const d = win({ 'D:\\Tools\\Git\\cmd\\git.exe': 'x', 'D:\\Tools\\Git\\bin': 'd' }, { Path: 'C:\\Windows\\System32;D:\\Tools\\Git\\cmd' });
        const dirs = enhancedPathDirs(d);
        expect(dirs.slice(-2)).toEqual(['D:\\Tools\\Git\\bin', 'D:\\Tools\\Git\\usr\\bin']);
        expect(dirs.indexOf('C:\\Windows\\System32')).toBeLessThan(dirs.indexOf('D:\\Tools\\Git\\usr\\bin'));
      });

      it('a per-user install under %LOCALAPPDATA%\\Programs\\Git is found with nothing on PATH', () => {
        const d = win({ 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin': 'd', 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\sh.exe': 'x' }, { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' });
        expect(resolveCommand('sh', d)).toBe('C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\sh.exe');
      });

      it('the standard %ProgramFiles%\\Git and %ProgramFiles(x86)%\\Git roots are found', () => {
        expect(resolveCommand('sh', win({ 'C:\\Program Files\\Git\\bin': 'd', 'C:\\Program Files\\Git\\bin\\sh.exe': 'x' }))).toBe('C:\\Program Files\\Git\\bin\\sh.exe');
        expect(resolveCommand('bash', win({ 'C:\\Program Files (x86)\\Git\\bin': 'd', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe': 'x' }, { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }))).toBe('C:\\Program Files (x86)\\Git\\bin\\bash.exe');
      });

      it('`bash` means Git\'s bash even when System32\'s bash.exe (the WSL launcher) is earlier on PATH', () => {
        const d = win({ 'C:\\Windows\\System32\\bash.exe': 'x', 'C:\\Program Files\\Git\\bin': 'd', 'C:\\Program Files\\Git\\bin\\bash.exe': 'x' }, { Path: 'C:\\Windows\\System32' });
        expect(resolveCommand('bash', d)).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
      });

      it('a `…\\cmd` PATH entry WITHOUT git.exe, or a root without bin, is not a Git install', () => {
        expect(gitForWindowsRoots(win({ 'D:\\Other\\bin': 'd' }, { Path: 'D:\\Other\\cmd' }))).toEqual([]);
        expect(gitForWindowsRoots(win({ 'D:\\Git\\cmd\\git.exe': 'x' }, { Path: 'D:\\Git\\cmd' }))).toEqual([]);
      });

      it('no Git at all: sh does not resolve, and the message says what to install', () => {
        expect(resolveCommand('sh', win({}))).toBeNull();
        expect(NO_POSIX_SHELL_MESSAGE).toMatch(/install Git for Windows \(https:\/\/git-scm\.com\/download\/win\)/);
      });

      it('the resolved Git sh.exe / bash.exe stay SHELLS: no durable-approval subject, ever', () => {
        const d = win({ 'C:\\Program Files\\Git\\bin': 'd', 'C:\\Program Files\\Git\\bin\\sh.exe': 'x', 'C:\\Program Files\\Git\\bin\\bash.exe': 'x' });
        for (const name of ['sh', 'bash']) {
          const resolved = resolveCommand(name, d);
          expect(isWindowsScriptHost(resolved as string)).toBe(true);
          expect(windowsApprovalArgv0(resolved, (path) => path)).toBeNull();
        }
      });
    });

    it('on POSIX a .exe is never guessed', () => {
      expect(resolveCommand('node', deps({ '/usr/local/bin/node.exe': 'x' }))).toBeNull();
    });
  });

  it('given a listDir that throws, should skip that dir rather than fail the resolution', () => {
    const d = deps({ '/home/me/.nvm/versions/node': 'd', '/custom/bin/tool': 'x' }, { listDir: () => { throw new Error('EACCES'); } });
    expect(resolveCommand('tool', d)).toBe('/custom/bin/tool');
  });
});
