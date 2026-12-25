import { it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert } from './riteway.js';
import { removeProfile } from '../browser-driver-client.js';

it('removes a profile a Chromium helper is still writing to', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'bw-remove-'));
  const dictionary = join(profile, 'Default', 'Shared Dictionary');
  await mkdir(dictionary, { recursive: true });
  const until = Date.now() + 400;
  const helper = async (id: number) => {
    for (let n = 0; Date.now() < until; n += 1) await writeFile(join(dictionary, `${id}-${n}`), '').catch(() => undefined);
  };
  const helpers = Promise.all(Array.from({ length: 8 }, (_, id) => helper(id)));
  await new Promise((done) => setTimeout(done, 50));
  const error = await removeProfile(profile).then(() => null, (reason: NodeJS.ErrnoException) => reason.code);
  await helpers;
  assert({
    given: 'files still being added to the profile for 0.4 s after the browser closed',
    should: 'keep trying until the profile is gone, not fail with ENOTEMPTY',
    actual: { error, left: existsSync(profile) },
    expected: { error: null, left: false },
  });
});
