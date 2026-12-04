import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  unlink: vi.fn(),
  appOrigin: vi.fn(),
}));

vi.mock('node:fs', () => ({ promises: { readFile: mocks.readFile, writeFile: mocks.writeFile, unlink: mocks.unlink } }));
vi.mock('electron', () => ({
  app: { isReady: () => true, getPath: () => '/desktop' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (data: Buffer) => data.toString('utf8'),
  },
}));
vi.mock('../logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../app-url', () => ({ getAppOrigin: mocks.appOrigin }));

import { loadAuthSession, saveAuthSession } from '../auth-storage';

const origin = 'https://pagespace.ai';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.appOrigin.mockReturnValue(origin);
});

test('persists the trusted issuing origin and refuses to restore the session on another deployment', async () => {
  const sessionToken = 'example-session';
  await saveAuthSession({ sessionToken, origin: 'https://untrusted.example' }, origin);
  mocks.readFile.mockResolvedValue(mocks.writeFile.mock.calls[0][1]);

  expect(await loadAuthSession()).toEqual({ sessionToken, origin });
  mocks.appOrigin.mockReturnValue('http://localhost:3000');
  expect(await loadAuthSession()).toBeNull();
});

test('does not restore an originless session from an older release', async () => {
  mocks.readFile.mockResolvedValue(Buffer.from(JSON.stringify({ sessionToken: 'legacy-session' })));

  expect(await loadAuthSession()).toBeNull();
});

test('a failed read never deletes the session path a sign-in may have just replaced', async () => {
  mocks.readFile.mockResolvedValue(Buffer.from('incomplete'));

  expect(await loadAuthSession()).toBeNull();
  expect(mocks.unlink).not.toHaveBeenCalled();
});
