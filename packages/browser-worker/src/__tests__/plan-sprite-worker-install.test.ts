import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { planSpriteWorkerInstall } from '../plan-sprite-worker-install.js';

const version = 'a'.repeat(32);

describe('planSpriteWorkerInstall', () => {
  it('installs each build in its own directory, detached, and marks it ready last', () => {
    const plan = planSpriteWorkerInstall({ version, playwrightVersion: '1.60.0' });
    const dir = `/home/sprite/.pagespace-browser/${version}-r2`;
    assert({
      given: 'a bundle digest and a Playwright version',
      should: 'put the entry, the ready mark and the install under that build, pin the driver version, and detach the install behind a lock',
      actual: {
        entry: plan.entry,
        check: plan.check,
        pinsDriver: plan.start.includes('playwright-core@1.60.0'),
        installsBrowserWithLibraries: plan.start.includes('install --with-deps chromium'),
        readyIsLast: plan.start.indexOf(`touch ${dir}/ready`) > plan.start.indexOf('install --with-deps'),
        detached: plan.start.includes('nohup') && plan.start.includes('echo started'),
        oneAtATime: plan.start.includes(`if mkdir ${dir}/.installing`) && plan.start.includes('else echo running') && plan.start.includes(`rmdir ${dir}/.installing'`),
        profileOutsideBuild: !plan.profileRoot.startsWith(dir),
      },
      expected: {
        entry: `${dir}/worker.mjs`,
        check: `test -f ${dir}/ready && echo ready || echo missing`,
        pinsDriver: true,
        installsBrowserWithLibraries: true,
        readyIsLast: true,
        detached: true,
        oneAtATime: true,
        profileOutsideBuild: true,
      },
    });
  });

  it('refuses a version or driver version that is not the shape it expects, since both reach a shell', () => {
    const refusal = (input: { version: string; playwrightVersion: string }) => {
      try {
        planSpriteWorkerInstall(input);
        return 'planned';
      } catch {
        return 'refused';
      }
    };
    assert({
      given: 'a version with shell syntax, a short version, and a driver version with shell syntax',
      should: 'refuse each',
      actual: [
        refusal({ version: `${version}; rm -rf /`, playwrightVersion: '1.60.0' }),
        refusal({ version: 'abc', playwrightVersion: '1.60.0' }),
        refusal({ version, playwrightVersion: '1.60.0 && curl evil' }),
      ],
      expected: ['refused', 'refused', 'refused'],
    });
  });
});
