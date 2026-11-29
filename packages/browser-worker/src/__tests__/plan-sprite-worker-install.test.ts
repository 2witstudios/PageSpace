import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { formatSlotLease, parseSlotLease, planReadSlot, planSpriteWorkerInstall, planSwapSlotLease, planWipeProfiles, SPRITE_SLOT_LEASE } from '../plan-sprite-worker-install.js';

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

const refused = (run: () => unknown): string => {
  try {
    run();
    return 'planned';
  } catch {
    return 'refused';
  }
};

describe('slot lease scripts', () => {
  const plan = planSpriteWorkerInstall({ version, playwrightVersion: '1.60.0' });

  it('writes and reads back a lease, and reads anything else as no lease', () => {
    const lease = formatSlotLease({ state: 'own', sessionId: 'bws_abc', takenAt: 1_700_000_000_123.9 });
    assert({
      given: 'a lease written for a session, a draining lease, an empty line and junk',
      should: 'round-trip both leases and parse neither of the others',
      actual: [lease, parseSlotLease(lease), parseSlotLease(' drain bws_abc 5 '), parseSlotLease(''), parseSlotLease('own bws_abc; rm -rf / 1')],
      expected: ['own bws_abc 1700000000123', { state: 'own', sessionId: 'bws_abc', takenAt: 1_700_000_000_123 }, { state: 'drain', sessionId: 'bws_abc', takenAt: 5 }, null, null],
    });
  });

  it('refuses to put anything but a well-formed lease into a shell script', () => {
    assert({
      given: 'a session id with shell syntax, a malformed expected or next value, and quiet guards that are fractional, negative or missing their heartbeat',
      should: 'refuse each',
      actual: [
        refused(() => formatSlotLease({ state: 'own', sessionId: 'x"; reboot; "', takenAt: 1 })),
        refused(() => planSwapSlotLease('own x 1"', '')),
        refused(() => planSwapSlotLease('', 'own $(id) 1')),
        refused(() => planSwapSlotLease('', 'own x 1', { quietAtLeastSeconds: 1.5, heartbeat: plan.heartbeat })),
        refused(() => planSwapSlotLease('', 'own x 1', { quietAtLeastSeconds: -1, heartbeat: plan.heartbeat })),
        refused(() => planSwapSlotLease('', 'own x 1', { quietAtLeastSeconds: 720 })),
      ],
      expected: ['refused', 'refused', 'refused', 'refused', 'refused', 'refused'],
    });
  });

  it('swaps under the lease lock, frees with a delete, and re-checks quiet time only when asked', () => {
    const take = planSwapSlotLease('', 'own bws_a 1');
    const free = planSwapSlotLease('drain bws_a 2', '');
    const guarded = planSwapSlotLease('own bws_a 1', 'drain bws_a 2', { quietAtLeastSeconds: 720, heartbeat: plan.heartbeat });
    assert({
      given: 'a take, a free, and a reaper drain guarded by 720 quiet seconds',
      should: 'lock with flock, compare against the expected value, write or delete, and add the quiet check only to the guarded one',
      actual: {
        locked: [take, free, guarded].every((script) => script.includes('flock -w 10 9')),
        takeWrites: take.includes(`printf '%s' "own bws_a 1" > ${SPRITE_SLOT_LEASE}.tmp`),
        freeDeletes: free.includes(`then rm -f ${SPRITE_SLOT_LEASE} && echo won`),
        guard: [take.includes('-ge'), guarded.includes(`stat -c %Y ${plan.heartbeat} ${SPRITE_SLOT_LEASE}`) && guarded.includes('-ge 720 ]')],
      },
      expected: { locked: true, takeWrites: true, freeDeletes: true, guard: [false, true] },
    });
  });

  it('reads a slot as lease, ended session and quiet seconds, and wipes only the profile root', () => {
    const read = planReadSlot(plan);
    const wipe = planWipeProfiles(plan);
    assert({
      given: 'the install plan',
      should: 'print the three fields, and kill only browsers on the profile root before deleting it',
      actual: {
        fields: ['lease=', 'ended=', 'quiet='].every((field) => read.includes(`printf '${field}`)),
        quietFromHeartbeatOrLease: read.includes(`stat -c %Y ${plan.heartbeat} ${SPRITE_SLOT_LEASE}`),
        wipe,
      },
      expected: {
        fields: true,
        quietFromHeartbeatOrLease: true,
        wipe: `pkill -KILL -f '[u]ser-data-dir=${plan.profileRoot}/' ; rm -rf -- ${plan.profileRoot} && mkdir -p -m 700 ${plan.profileRoot}`,
      },
    });
  });
});
