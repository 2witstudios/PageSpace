import { describe, it, expect, vi } from 'vitest';
import {
  createDriveEnv,
  ensureHomeDriveEnv,
  listDriveEnvs,
  renameDriveEnv,
  deleteDriveEnv,
  rebuildDriveEnv,
  deriveDriveEnvStatus,
  toDriveEnvDTO,
  type CreateDriveEnvDeps,
  type EnsureHomeDriveEnvDeps,
  type DeleteDriveEnvDeps,
  type RebuildDriveEnvDeps,
} from '../drive-envs';
import { DEFAULT_ORG_POLICIES } from '../../../organizations/policies-core';
import { isUniqueViolation } from '../drive-envs-store';
import { driveEnvDtoSchema } from '../../../drive-envs/env-contract';
import { getDriveEnvLimit } from '../../sandbox/quota';
import { SandboxSpriteReplacedError } from '../../sandbox/sandbox-host';
import { DRIVE_ID, ENV_ID, NOW, PAYER_ID, makeDriveEnvStore, makeEnvRecord, makeLocalRecord, makeSpriteHost } from './fakes';

const SANDBOX_ID = 'pgs-env-abc';

function makeCreateDeps(
  store: ReturnType<typeof makeDriveEnvStore>,
  over: Partial<CreateDriveEnvDeps> = {},
): CreateDriveEnvDeps {
  return {
    store: store.store,
    getDriveOrgPolicies: async () => null,
    resolvePayer: async () => ({ payerId: PAYER_ID, tier: 'pro' }),
    now: () => NOW,
    admitCreator: async () => ({ allowed: true }),
    ...over,
  };
}

function makeDeleteDeps(
  store: ReturnType<typeof makeDriveEnvStore>,
  host: ReturnType<typeof makeSpriteHost>,
): DeleteDriveEnvDeps {
  return { store: store.store, host: host.host, now: () => NOW };
}

describe('persistent environments follow the org policy', () => {
  const off = async () => ({ ...DEFAULT_ORG_POLICIES, persistentEnvironments: false });

  it('POL-10 refuses to create an environment when the org turns them off, and writes nothing', async () => {
    const store = makeDriveEnvStore();
    const create = vi.spyOn(store.store, 'createIfUnderLimit');
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: 'u', deps: makeCreateDeps(store, { getDriveOrgPolicies: off }) });
    expect(result).toMatchObject({ ok: false, reason: 'org_policy' });
    expect(create).not.toHaveBeenCalled();
  });

  it('POL-10 creates normally when the org allows them, or the drive has no org', async () => {
    for (const read of [async () => ({ ...DEFAULT_ORG_POLICIES, persistentEnvironments: true }), async () => null]) {
      const store = makeDriveEnvStore();
      const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: 'u', deps: makeCreateDeps(store, { getDriveOrgPolicies: read }) });
      expect(result.ok).toBe(true);
    }
  });
});

describe('createDriveEnv', () => {
  it('should mint a row WITHOUT provisioning — envs provision lazily, on the first session inside one', async () => {
    const store = makeDriveEnvStore();
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: 'user-1', deps: makeCreateDeps(store) });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.driveId).toBe(DRIVE_ID);
    expect(result.env.name).toBe('staging');
    expect(result.env.sandboxId).toBeNull();
    expect(result.env.spriteKey).toBeNull();
  });

  it('WAL-2 (partial) [D-OW-28] a creator at their cap of the org\'s credits is refused, and nothing is minted', async () => {
    const store = makeDriveEnvStore();
    const createIfUnderLimit = vi.spyOn(store.store, 'createIfUnderLimit');
    const asked: Array<{ driveId: string; userId: string }> = [];
    const result = await createDriveEnv({
      driveId: DRIVE_ID,
      name: 'staging',
      createdBy: 'member-marcus',
      deps: makeCreateDeps(store, {
        admitCreator: async (input) => {
          asked.push(input);
          return { allowed: false, message: 'cap reached' };
        },
      }),
    });

    expect(result).toEqual({ ok: false, reason: 'member_cap_reached', message: 'cap reached' });
    expect(asked).toEqual([{ driveId: DRIVE_ID, userId: 'member-marcus' }]);
    expect(createIfUnderLimit).not.toHaveBeenCalled();
  });

  it('SEAT-9 (partial) a LAPSED org refuses the create as org_lapsed, not as the member\'s cap, and nothing is minted', async () => {
    const store = makeDriveEnvStore();
    const createIfUnderLimit = vi.spyOn(store.store, 'createIfUnderLimit');
    const result = await createDriveEnv({
      driveId: DRIVE_ID,
      name: 'staging',
      createdBy: 'member-marcus',
      deps: makeCreateDeps(store, { admitCreator: async () => ({ allowed: false, code: 'org_lapsed', message: 'lapsed' }) }),
    });
    expect(result).toEqual({ ok: false, reason: 'org_lapsed', message: 'lapsed' });
    expect(createIfUnderLimit).not.toHaveBeenCalled();
  });

  it('given a vanished drive, should fail closed rather than meter the request against anybody else', async () => {
    const store = makeDriveEnvStore();
    const countEnvsOwnedBy = vi.spyOn(store.store, 'countEnvsOwnedBy');
    const result = await createDriveEnv({
      driveId: DRIVE_ID,
      name: 'staging',
      createdBy: null,
      deps: makeCreateDeps(store, { getDriveOrgPolicies: async () => null, resolvePayer: async () => null }),
    });

    expect(result).toEqual({ ok: false, reason: 'drive_not_found' });
    expect(countEnvsOwnedBy).not.toHaveBeenCalled();
  });

  it('given a duplicate name in the drive, should answer name_taken — the unique index resolves concurrent creates', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ name: 'staging' })]);
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: null, deps: makeCreateDeps(store) });
    expect(result).toEqual({ ok: false, reason: 'name_taken' });
  });

  it('given the payer is AT their tier ceiling, should refuse before minting a row', async () => {
    const store = makeDriveEnvStore();
    store.ownedEnvs.set(PAYER_ID, getDriveEnvLimit('pro'));
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: null, deps: makeCreateDeps(store) });

    expect(result).toEqual({ ok: false, reason: 'quota_exceeded', denial: 'env_limit_reached', limit: getDriveEnvLimit('pro') });
    expect(store.rows.size).toBe(0);
  });

  it('given a FREE-tier payer, should refuse as tier_ineligible — envs are a paid-tier feature', async () => {
    const store = makeDriveEnvStore();
    const result = await createDriveEnv({
      driveId: DRIVE_ID,
      name: 'staging',
      createdBy: null,
      deps: makeCreateDeps(store, { getDriveOrgPolicies: async () => null, resolvePayer: async () => ({ payerId: PAYER_ID, tier: 'free' }) }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result).toMatchObject({ reason: 'quota_exceeded', denial: 'tier_ineligible' });
    expect(store.rows.size).toBe(0);
  });

  it('given the pre-check passed but the payer hit the ceiling first, should still refuse — the STRUCTURAL check is the real one', async () => {
    // The race Codex named: two admins create differently-NAMED envs for one
    // payer at the ceiling. `(driveId, name)` uniqueness cannot serialize them,
    // and both advisory pre-checks read "under". The count-and-insert under the
    // per-payer advisory lock is what actually holds the line, so a create that
    // passed the pre-check must still be refused by the store.
    const store = makeDriveEnvStore();
    const deps = makeCreateDeps(store);
    // Under the ceiling when the pre-check reads...
    store.ownedEnvs.set(PAYER_ID, getDriveEnvLimit('pro') - 1);
    const countEnvsOwnedBy = vi.spyOn(store.store, 'countEnvsOwnedBy').mockImplementation(async (payerId) => {
      // ...and AT it by the time the insert serializes behind the other admin.
      const seen = store.ownedEnvs.get(payerId) ?? 0;
      store.ownedEnvs.set(payerId, getDriveEnvLimit('pro'));
      return seen;
    });

    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: null, deps });

    expect(countEnvsOwnedBy).toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      reason: 'quota_exceeded',
      denial: 'env_limit_reached',
      limit: getDriveEnvLimit('pro'),
    });
    expect(store.rows.size).toBe(0);
  });

  it('should hand the store the payer AND the tier ceiling — the lock is per PAYER, not per drive', async () => {
    // Per-drive serialization would let one payer's two drives race past a
    // ceiling that is defined across every drive they own.
    const store = makeDriveEnvStore();
    const createIfUnderLimit = vi.spyOn(store.store, 'createIfUnderLimit');
    await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: null, deps: makeCreateDeps(store) });
    expect(createIfUnderLimit).toHaveBeenCalledWith(
      expect.objectContaining({ payerId: PAYER_ID, maxEnvs: getDriveEnvLimit('pro') }),
    );
  });

  it('should meter the DRIVE OWNER, not the creator — an env is drive-owned and drive-billed', async () => {
    const store = makeDriveEnvStore();
    const countEnvsOwnedBy = vi.spyOn(store.store, 'countEnvsOwnedBy');
    await createDriveEnv({ driveId: DRIVE_ID, name: 'staging', createdBy: 'some-member', deps: makeCreateDeps(store) });
    expect(countEnvsOwnedBy).toHaveBeenCalledWith(PAYER_ID);
  });
});

describe('listDriveEnvs / the DTO', () => {
  it('should serve contract-valid DTOs carrying no Sprite pointer at all', async () => {
    const store = makeDriveEnvStore([
      makeEnvRecord({ id: 'env-a', name: 'dev' }),
      makeEnvRecord({ id: 'env-b', name: 'staging', sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' }),
    ]);
    const dtos = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: store.store, now: () => NOW, liveConnection: () => null } });

    expect(dtos.map((d) => d.name)).toEqual(['dev', 'staging']);
    for (const dto of dtos) expect(driveEnvDtoSchema.parse(dto)).toEqual(dto);
    expect(JSON.stringify(dtos)).not.toContain(SANDBOX_ID);
  });

  it('should report status from the pointer columns, checking the teardown stamp FIRST', () => {
    // A torn-down env KEEPS its sandboxId (a reclaim needs that pointer), so
    // testing the name first would report a destroyed VM as running.
    expect(deriveDriveEnvStatus({ sandboxId: null, spriteTornDownAt: null })).toBe('none');
    expect(deriveDriveEnvStatus({ sandboxId: SANDBOX_ID, spriteTornDownAt: null })).toBe('running');
    expect(deriveDriveEnvStatus({ sandboxId: SANDBOX_ID, spriteTornDownAt: NOW })).toBe('stopped');
  });

  it('should project a stopped env as stopped, never as ended — an env outlives its machine', () => {
    const dto = toDriveEnvDTO(makeEnvRecord({ sandboxId: SANDBOX_ID, spriteTornDownAt: NOW }));
    expect(dto.status).toBe('stopped');
    expect(dto.createdAt).toBe(NOW.toISOString());
  });

  it('should project isHome, so a client can show Home as the default env — and the result must satisfy the wire schema', () => {
    const home = toDriveEnvDTO(makeEnvRecord({ name: 'Home', isHome: true }));
    expect(home.isHome).toBe(true);
    expect(driveEnvDtoSchema.safeParse(home).success).toBe(true);
    expect(toDriveEnvDTO(makeEnvRecord()).isHome).toBe(false);
  });

  describe('substrate (Local Environments epic)', () => {
    it('should project a Sprite row with substrate sprite and a Sprite status, and the result must satisfy the wire schema', () => {
      const dto = toDriveEnvDTO(makeEnvRecord({ sandboxId: SANDBOX_ID }));
      expect(dto.substrate).toBe('sprite');
      expect(dto.status).toBe('running');
      expect(driveEnvDtoSchema.safeParse(dto).success).toBe(true);
    });

    it('given a local row WITH its drive_env_local facts, should project substrate local, the machine label, the CONNECTION status, and its access level and exceptions (LEN-7, LEN-13) — never a Sprite status', () => {
      const dto = toDriveEnvDTO(makeEnvRecord({ substrate: 'local' }), { label: 'jono-macstudio', status: 'connected', enrolled: true, serverPolicy: { ops: ['fs_read'], checkpoint: false }, ownerId: 'user-1', capabilities: { shell: true, pty: false, fs: true, checkpoint: false }, paused: false, accessLevel: 'full_access', effectiveAccessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'ask_me' }] });
      expect(dto).toEqual({ id: ENV_ID, driveId: DRIVE_ID, name: 'staging', isHome: false, substrate: 'local', status: 'connected', label: 'jono-macstudio', enrolled: true, serverPolicy: { ops: ['fs_read'], checkpoint: false }, ownerId: 'user-1', capabilities: { shell: true, pty: false, fs: true, checkpoint: false }, paused: false, accessLevel: 'full_access', effectiveAccessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'ask_me' }], visibleToGlobalAssistant: false, createdAt: NOW.toISOString() });
      expect(driveEnvDtoSchema.safeParse(dto).success).toBe(true);
    });

    it('given a local row, should ignore the Sprite pointer columns for status (they are CHECK-forbidden anyway)', () => {
      const dto = toDriveEnvDTO(makeEnvRecord({ substrate: 'local' }), { label: 'm', status: 'disconnected', enrolled: false, serverPolicy: { ops: [], checkpoint: false }, ownerId: 'user-1', capabilities: null, paused: false, accessLevel: null, effectiveAccessLevel: null, agentExceptions: [] });
      expect(dto.status).toBe('disconnected');
    });

    it('given a local row WITHOUT its facts, should throw rather than invent a label or a status (fail loud, never lie to the UI)', () => {
      expect(() => toDriveEnvDTO(makeEnvRecord({ substrate: 'local' }))).toThrow(/drive_env_local/);
    });

    it('given a Sprite row WITH stray local facts, should ignore them (facts do not change the substrate)', () => {
      const dto = toDriveEnvDTO(makeEnvRecord({ sandboxId: SANDBOX_ID }), { label: 'x', status: 'connected', enrolled: true, serverPolicy: { ops: [], checkpoint: false }, ownerId: 'user-1', capabilities: null, paused: false, accessLevel: null, effectiveAccessLevel: null, agentExceptions: [] });
      expect(dto.substrate).toBe('sprite');
      expect(dto.status).toBe('running');
      expect('label' in dto).toBe(false);
    });
  });

  describe('listing joins the local facts (carried from the t05 review)', () => {
    it('given a drive with a Sprite env and an enrolled local env, should return both — the local one with its label and a derived connection status — and never throw', async () => {
      const fake = makeDriveEnvStore([makeEnvRecord({ id: 'env-s', name: 'cloud' }), makeEnvRecord({ id: 'env-l', name: 'mac', substrate: 'local', createdAt: new Date(NOW.getTime() + 1) })]);
      fake.local.set('env-l', makeLocalRecord({ envId: 'env-l', label: 'jono-macstudio', enrolledAt: NOW, lastSeenAt: NOW }));
      const dtos = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: () => null } });
      expect(dtos.map((d) => [d.id, d.substrate, d.status])).toEqual([
        ['env-s', 'sprite', 'none'],
        ['env-l', 'local', 'connected'],
      ]);
      const local = dtos[1];
      expect(local?.substrate === 'local' && local.label).toBe('jono-macstudio');
      expect(local?.substrate === 'local' && local.enrolled).toBe(true);
    });

    it('given a local env, should project its stored serverPolicy onto the DTO (wave 3\'s settings page reads it here); a stored value the parser refuses projects as deny-all', async () => {
      const fake = makeDriveEnvStore([makeEnvRecord({ substrate: 'local' })]);
      fake.local.set(ENV_ID, makeLocalRecord({ serverPolicy: { ops: ['fs_read', 'exec'], checkpoint: false } }));
      const [dto] = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: () => null } });
      expect(dto?.substrate === 'local' && dto.serverPolicy).toEqual({ ops: ['fs_read', 'exec'], checkpoint: false });
      fake.local.set(ENV_ID, makeLocalRecord({ serverPolicy: { ops: ['rm_rf'], checkpoint: false } }));
      const [drifted] = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: () => null } });
      expect(drifted?.substrate === 'local' && drifted.serverPolicy).toEqual({ ops: [], checkpoint: false });
    });

    it('given a local env whose machine has NOT enrolled yet, should project enrolled: false and disconnected — the awaiting-enrollment row the sidebar offers a new code for', async () => {
      const fake = makeDriveEnvStore([makeEnvRecord({ id: 'env-l', name: 'mac', substrate: 'local' })]);
      fake.local.set('env-l', makeLocalRecord({ envId: 'env-l', enrolledAt: null, enrollmentCodeHash: 'hash', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000) }));
      const [dto] = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: () => null } });
      expect(dto?.substrate === 'local' && { status: dto.status, enrolled: dto.enrolled }).toEqual({ status: 'disconnected', enrolled: false });
    });

    it('given a local env whose sibling is GONE (owner erased under Art 17), should still list it as disconnected with the env name as its label rather than throw for the whole drive', async () => {
      const fake = makeDriveEnvStore([makeEnvRecord({ id: 'env-dead', name: 'old-laptop', substrate: 'local' })]);
      const dtos = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: () => null } });
      expect(dtos).toEqual([expect.objectContaining({ id: 'env-dead', substrate: 'local', status: 'disconnected', label: 'old-laptop' })]);
    });

    it('given the live registry reports a socket for the env, should report connected even when lastSeenAt is stale', async () => {
      const fake = makeDriveEnvStore([makeEnvRecord({ id: 'env-l', name: 'mac', substrate: 'local' })]);
      fake.local.set('env-l', makeLocalRecord({ envId: 'env-l', enrolledAt: NOW, lastSeenAt: new Date(0) }));
      const dtos = await listDriveEnvs({ driveId: DRIVE_ID, deps: { store: fake.store, now: () => NOW, liveConnection: (envId) => (envId === 'env-l' ? 'connected' : null) } });
      expect(dtos[0]?.status).toBe('connected');
    });
  });
});

describe('renameDriveEnv', () => {
  it('should move the name and nothing else — the id, key and filesystem are untouched', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ spriteKey: 'key-1', sandboxId: SANDBOX_ID })]);
    const result = await renameDriveEnv({ envId: ENV_ID, name: 'prod', deps: { store: store.store, now: () => NOW } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.name).toBe('prod');
    expect(result.env.id).toBe(ENV_ID);
    expect(result.env.spriteKey).toBe('key-1');
    expect(result.env.sandboxId).toBe(SANDBOX_ID);
  });

  it('given the new name is taken in the drive, should refuse — a name is an address', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ id: 'env-a', name: 'dev' }), makeEnvRecord({ id: 'env-b', name: 'prod' })]);
    const result = await renameDriveEnv({ envId: 'env-a', name: 'prod', deps: { store: store.store, now: () => NOW } });
    expect(result).toEqual({ ok: false, reason: 'name_taken' });
  });

  it('given no such env, should answer not_found', async () => {
    const store = makeDriveEnvStore();
    const result = await renameDriveEnv({ envId: 'nope', name: 'prod', deps: { store: store.store, now: () => NOW } });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('deleteDriveEnv', () => {
  it('given live sessions and no force, should refuse and touch NOTHING', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: `inst-${SANDBOX_ID}` })]);
    store.liveSessions.set(ENV_ID, 2);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: `inst-${SANDBOX_ID}` } } });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: false, reason: 'live_sessions', liveSessionCount: 2 });
    expect(host.calls.kill).toEqual([]);
    expect(store.calls.deleteIfUnoccupied).toBe(0);
    expect(store.rows.has(ENV_ID)).toBe(true);
  });

  it('given live sessions AND force, should tear the Sprite down and delete the row', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: `inst-${SANDBOX_ID}` })]);
    store.liveSessions.set(ENV_ID, 2);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: `inst-${SANDBOX_ID}` } } });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: true, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: true });
    expect(host.live.has(SANDBOX_ID)).toBe(false);
    expect(store.rows.has(ENV_ID)).toBe(false);
  });

  it('should DELETE the row before killing anything — the kill must not be able to reach a live session', async () => {
    // The ordering IS the safety property. While the kill came first, a session
    // that bound between the unlocked count and the kill lost the environment's
    // filesystem and the caller was then told the delete had failed. Killing
    // only after the row is gone makes that unreachable: no session is bound to
    // a row that does not exist, and none can become bound.
    const order: string[] = [];
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: `inst-${SANDBOX_ID}` })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: `inst-${SANDBOX_ID}` } } });
    // RECORDED, not asserted inline: `killDeletedEnvSprite` catches everything the
    // kill throws (a failed kill must not fail the delete), so an `expect` in here
    // would be swallowed and the test would pass whatever the row state was.
    let rowGoneWhenKillRan: boolean | undefined;
    const realKill = host.host.kill.bind(host.host);
    host.host.kill = async (input) => {
      order.push('kill');
      rowGoneWhenKillRan = !store.rows.has(ENV_ID);
      await realKill(input);
    };
    const realDelete = store.store.deleteIfUnoccupied.bind(store.store);
    store.store.deleteIfUnoccupied = async (deleteInput) => {
      order.push('deleteIfUnoccupied');
      return realDelete(deleteInput);
    };

    await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(order).toEqual(['deleteIfUnoccupied', 'kill']);
    // The row was ALREADY gone when the kill ran — not merely scheduled to be.
    expect(rowGoneWhenKillRan).toBe(true);
    // No intent stamp on this path any more: there is no row left to carry one,
    // and the outbox is the record instead.
    expect(store.calls.requestTeardown).toBe(0);
  });

  it('given a host that throws SYNCHRONOUSLY, should still answer the delete rather than 500 it', async () => {
    // Everything after the commit runs on a delete that has already succeeded, so
    // anything it lets escape turns that success into a 500 — the exact failure
    // the post-commit ordering exists to prevent. `SandboxHost.kill` returns a
    // promise, but it is an INTERFACE: a non-`async` implementation can throw
    // before any rejection handler is attached. The contract must not depend on
    // every future host remembering to be `async`.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    host.host.kill = (() => {
      throw new Error('control plane client blew up before returning a promise');
    }) as typeof host.host.kill;

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(store.rows.has(ENV_ID)).toBe(false);
    expect(store.reclaims.get(SANDBOX_ID)).toBe('inst-1');
  });

  it('given a kill that never answers, should still answer the delete and leave the VM to the outbox', async () => {
    // The delete has COMMITTED by the time the kill runs, so a control plane that
    // stops answering must not hold the request open: every millisecond after the
    // commit is a user waiting on work whose outcome cannot change their answer.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    // A kill that never settles, at all.
    host.host.kill = () => new Promise<void>(() => {});
    // Fire the deadline immediately rather than really waiting for it.
    const fired: number[] = [];
    const setTimeoutFn = ((fn: () => void, ms: number) => {
      fired.push(ms);
      return setTimeout(fn, 0);
    }) as DeleteDriveEnvDeps['setTimeoutFn'];

    const result = await deleteDriveEnv({
      envId: ENV_ID,
      force: false,
      deps: { ...makeDeleteDeps(store, host), setTimeoutFn },
    });

    // Deleted — and honest about not having confirmed the machine stopped.
    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(store.rows.has(ENV_ID)).toBe(false);
    // The pointer is in the outbox, so the cron finishes what the stall interrupted.
    expect(store.reclaims.get(SANDBOX_ID)).toBe('inst-1');
    // A real deadline was armed, not an accidental zero.
    expect(fired).toEqual([5_000]);
  });

  it('should CAS the kill on the INSTANCE the row records, not just the name', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });

    await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(host.calls.kill).toEqual([{ sandboxId: SANDBOX_ID, expectedInstanceId: 'inst-1' }]);
  });

  it('given the kill FAILS, should still report the env deleted and hand the VM to the reclaim outbox', async () => {
    // The env IS gone — that is what the caller asked for and it succeeded. What
    // failed is a best-effort cleanup whose retry the outbox owns, so there is
    // no failure here the caller could act on. `spriteTornDown: false` is the
    // honest report that this request did not itself stop the machine.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } }, killError: new Error('control plane down') });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(store.rows.has(ENV_ID)).toBe(false);
    // The pointer OUTLIVED the row, which is the whole guarantee: the AFTER
    // DELETE trigger parked it, and the reconciler retries it forever.
    expect(store.reclaims.get(SANDBOX_ID)).toBe('inst-1');
    // The VM really is still up — so the outbox entry is not bookkeeping, it is
    // the only thing standing between this failure and a Sprite that bills forever.
    expect(host.live.has(SANDBOX_ID)).toBe(true);
  });

  it('given a REPLACEMENT VM already holds the name, should treat the target as gone and finish the delete', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({
      seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } },
      killError: new SandboxSpriteReplacedError(SANDBOX_ID, 'inst-1', 'inst-2'),
    });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result.ok).toBe(true);
    expect(store.rows.has(ENV_ID)).toBe(false);
  });

  it('given a never-provisioned env, should delete without killing anything', async () => {
    const store = makeDriveEnvStore([makeEnvRecord()]);
    const host = makeSpriteHost();

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(host.calls.kill).toEqual([]);
    expect(store.rows.has(ENV_ID)).toBe(false);
  });

  it('given an ALREADY torn-down env, should delete without re-killing a confirmed-dead Sprite', async () => {
    const store = makeDriveEnvStore([
      makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1', spriteTornDownAt: NOW }),
    ]);
    const host = makeSpriteHost();

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(host.calls.kill).toEqual([]);
  });

  it('given a live Sprite, should ALWAYS enqueue the pointer — the row is deleted while it still reads live', async () => {
    // The cost of killing last, stated as a test. The trigger fires on
    // `sandboxId IS NOT NULL AND spriteTornDownAt IS NULL`, and at delete time
    // that is still true because nothing has been killed yet — so every delete
    // of a running env leaves an outbox row, including the ones whose kill then
    // succeeds a moment later.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: true });
    expect(store.reclaims.get(SANDBOX_ID)).toBe('inst-1');
    // Harmless, and self-healing rather than a leak in the other direction:
    // `killSprite` is idempotent, so the cron's kill of this already-dead VM is
    // a no-op that then releases the row. The alternative — killing first so the
    // trigger stays quiet — is the bug this ordering exists to prevent.
    expect(host.live.has(SANDBOX_ID)).toBe(false);
  });

  it('given a REPLACEMENT VM took the name between the delete and the kill, should not destroy it', async () => {
    // A re-provision cannot race a row that no longer exists, but the NAME is
    // deterministic and reusable, so a replacement can still appear under it.
    // The instance guard is what stops this call destroying somebody else's new
    // machine — and a refusal here is deliberately NOT a confirmation, because
    // the outbox row must go on chasing whatever is alive under that name.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({
      seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } },
      killError: new SandboxSpriteReplacedError(SANDBOX_ID, 'inst-1', 'inst-2'),
    });

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(store.rows.has(ENV_ID)).toBe(false);
    expect(store.reclaims.get(SANDBOX_ID)).toBe('inst-1');
    expect(host.live.has(SANDBOX_ID)).toBe(true);
  });

  it('given a session binds after the cheap count, should refuse the delete AND leave the machine untouched', async () => {
    // The regression test for the race this ordering fixes. A session appears
    // between the unlocked pre-count and the locked delete; the atomic re-guard
    // refuses, as it always did. What is new is the second half: the
    // environment's machine is still RUNNING when the caller is told the delete
    // was refused. Under the old kill-first ordering this same interleaving
    // returned the same refusal while the shared filesystem was already gone —
    // a refusal that read as "nothing happened" and was not.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    const realDelete = store.store.deleteIfUnoccupied.bind(store.store);
    store.store.deleteIfUnoccupied = async (deleteInput) => {
      store.liveSessions.set(ENV_ID, 1);
      return realDelete(deleteInput);
    };

    const result = await deleteDriveEnv({ envId: ENV_ID, force: false, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: false, reason: 'live_sessions', liveSessionCount: 1 });
    expect(store.rows.has(ENV_ID)).toBe(true);
    // Nothing was touched — the whole point.
    expect(host.calls.kill).toEqual([]);
    expect(host.live.has(SANDBOX_ID)).toBe(true);
    expect(store.rows.get(ENV_ID)?.spriteTornDownAt).toBeNull();
    expect(store.rows.get(ENV_ID)?.teardownRequestedAt).toBeNull();
  });

  it('given force, should delete even when a session binds after the cheap count', async () => {
    // Forcing means the caller was told sessions are live and said destroy them
    // anyway, so the atomic re-guard skips the count — not the lock.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    const realDelete = store.store.deleteIfUnoccupied.bind(store.store);
    store.store.deleteIfUnoccupied = async (deleteInput) => {
      store.liveSessions.set(ENV_ID, 1);
      return realDelete(deleteInput);
    };

    const result = await deleteDriveEnv({ envId: ENV_ID, force: true, deps: makeDeleteDeps(store, host) });

    expect(result).toEqual({ ok: true, spriteTornDown: true });
    expect(store.rows.has(ENV_ID)).toBe(false);
  });

  it('given no such env, should answer not_found', async () => {
    const store = makeDriveEnvStore();
    const result = await deleteDriveEnv({ envId: 'nope', force: false, deps: makeDeleteDeps(store, makeSpriteHost()) });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('isUniqueViolation', () => {
  it('given drizzle\'s WRAPPED error, should recognize the unique violation', () => {
    // `drizzle-orm@0.45.2`'s pg-core rethrows every driver error as
    // `DrizzleQueryError` with the original on `.cause`, so a top-level `.code`
    // test matches nothing that comes back from an insert — and a duplicate
    // environment name escapes as a 500 instead of the 409 the route sends.
    const driverError = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const wrapped = Object.assign(new Error('Failed query: insert into "drive_envs"'), { cause: driverError });
    expect(isUniqueViolation(wrapped)).toBe(true);
  });

  it('given a BARE driver error, should still recognize it — the shape is a dependency detail', () => {
    expect(isUniqueViolation(Object.assign(new Error('dup'), { code: '23505' }))).toBe(true);
  });

  it('given any other failure, should not claim a name collision', () => {
    const other = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    expect(isUniqueViolation(Object.assign(new Error('Failed query'), { cause: other }))).toBe(false);
    expect(isUniqueViolation(new Error('connection refused'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });

  it('given a CYCLIC cause chain, should terminate', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    expect(isUniqueViolation(a)).toBe(false);
  });
});

describe('rebuildDriveEnv', () => {
  function makeRebuildDeps(
    store: ReturnType<typeof makeDriveEnvStore>,
    host: ReturnType<typeof makeSpriteHost>,
    over: Partial<RebuildDriveEnvDeps> = {},
  ): RebuildDriveEnvDeps {
    return {
      store: store.store,
      host: host.host,
      // Stands in for the app's binding of `ensureSpriteHolderSandbox`: mints a
      // VM under the env's deterministic name and records it, exactly as the
      // real `create` arm does.
      ensureSandbox: async (row) => {
        const handle = await host.host.provision({ name: SANDBOX_ID, substrate: { kind: 'sprite' }, options: {} });
        await store.store.updateSpriteIdentity({
          envId: row.id,
          previousSandboxId: row.sandboxId,
          spriteKey: SANDBOX_ID,
          sandboxId: handle.sandboxId,
          spriteInstanceId: handle.spriteInstanceId ?? null,
          egressPolicyToken: null,
          stamps: { lastActiveAt: NOW, teardownRequestedAt: null, spriteTornDownAt: null },
          now: NOW,
        });
        return { ok: true, sandboxId: handle.sandboxId, resumed: false };
      },
      now: () => NOW,
      admitOrgActive: async () => ({ allowed: true }),
      authorizeStart: async () => ({ ok: true }),
      ...over,
    };
  }

  it.each(['no_credits', 'tier_ineligible'])('given a new machine that would be refused (%s), should leave the old machine and its files alone', async (reason) => {
    const row = makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' });
    const store = makeDriveEnvStore([row]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    const deps = makeRebuildDeps(store, host, { authorizeStart: async () => ({ ok: false, reason }) });
    expect(await rebuildDriveEnv({ envId: ENV_ID, deps })).toEqual({ ok: false, reason: 'start_refused', detail: reason });
    expect(host.calls.kill).toEqual([]);
    expect(host.calls.provision).toEqual([]);
    expect(store.rows.get(ENV_ID)).toEqual(row);
  });

  it('SEAT-9 (partial) review #2761: a LAPSED org\'s env is not rebuilt — refused org_lapsed BEFORE any teardown or provision', async () => {
    const store = makeDriveEnvStore([makeEnvRecord()]);
    const host = makeSpriteHost();
    const asked: string[] = [];
    const deps = makeRebuildDeps(store, host, {
      admitOrgActive: async ({ driveId }) => {
        asked.push(driveId);
        return { allowed: false, code: 'org_lapsed', message: 'lapsed' };
      },
    });
    expect(await rebuildDriveEnv({ envId: ENV_ID, deps })).toEqual({ ok: false, reason: 'org_lapsed', message: 'lapsed' });
    expect(asked).toEqual([DRIVE_ID]);
    expect(host.calls.kill).toEqual([]);
    expect(host.calls.provision).toEqual([]);
  });

  it('given a LOCAL env, should refuse substrate_unsupported BEFORE any teardown or provision — the machine is the user\'s, there is no Sprite to replace (C1)', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ substrate: 'local' })]);
    const host = makeSpriteHost();
    const deps = makeRebuildDeps(store, host);
    let ensured = 0;
    deps.ensureSandbox = async (row) => {
      ensured += 1;
      return { ok: true, sandboxId: row.id, resumed: false };
    };
    expect(await rebuildDriveEnv({ envId: ENV_ID, deps })).toEqual({ ok: false, reason: 'substrate_unsupported' });
    expect(host.calls.kill).toEqual([]);
    expect(host.calls.provision).toEqual([]);
    expect(ensured).toBe(0);
    expect(store.rows.get(ENV_ID)).toEqual(makeEnvRecord({ substrate: 'local' }));
  });

  it('should KILL before it re-provisions — a deterministic name would otherwise hand back the same disk', async () => {
    const order: string[] = [];
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({
      seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } },
      nextInstanceId: () => 'inst-2',
    });
    const realKill = host.host.kill.bind(host.host);
    host.host.kill = async (input) => {
      order.push('kill');
      await realKill(input);
    };
    const deps = makeRebuildDeps(store, host);
    const ensure = deps.ensureSandbox;
    deps.ensureSandbox = async (row) => {
      order.push('provision');
      return ensure(row);
    };

    const result = await rebuildDriveEnv({ envId: ENV_ID, deps });

    expect(result).toEqual({ ok: true, sandboxId: SANDBOX_ID });
    expect(order).toEqual(['kill', 'provision']);
    // Same env id, same Sprite name, DIFFERENT VM — that is what a rebuild is.
    expect(store.rows.get(ENV_ID)?.spriteInstanceId).toBe('inst-2');
    expect(store.rows.get(ENV_ID)?.spriteTornDownAt).toBeNull();
  });

  it('given the kill FAILS, should abort and leave the env on the machine it had', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } }, killError: new Error('nope') });
    const deps = makeRebuildDeps(store, host);
    const ensureSandbox = vi.fn(deps.ensureSandbox);
    deps.ensureSandbox = ensureSandbox;

    const result = await rebuildDriveEnv({ envId: ENV_ID, deps });

    expect(result).toMatchObject({ ok: false, reason: 'teardown_failed' });
    expect(ensureSandbox).not.toHaveBeenCalled();
    expect(store.rows.get(ENV_ID)?.spriteInstanceId).toBe('inst-1');
  });

  it('given the confirmation CAS refused, should abort WITHOUT provisioning — a live replacement is not a rebuild', async () => {
    // A concurrent provision put a live instance 2 on the row while our kill
    // ran. Continuing would resume THAT machine and report a rebuild over a
    // filesystem this call never destroyed — the exact lie the
    // kill-before-provision ordering exists to prevent.
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    const realKill = host.host.kill.bind(host.host);
    host.host.kill = async (killInput) => {
      await realKill(killInput);
      const row = store.rows.get(ENV_ID);
      if (row) store.rows.set(ENV_ID, { ...row, spriteInstanceId: 'inst-2' });
    };
    const deps = makeRebuildDeps(store, host);
    const ensureSandbox = vi.fn(deps.ensureSandbox);
    deps.ensureSandbox = ensureSandbox;

    const result = await rebuildDriveEnv({ envId: ENV_ID, deps });

    expect(result).toEqual({ ok: false, reason: 'teardown_failed', detail: 'teardown_not_confirmed' });
    expect(ensureSandbox).not.toHaveBeenCalled();
  });

  it('given a never-provisioned env, should just provision — there is nothing to tear down', async () => {
    const store = makeDriveEnvStore([makeEnvRecord()]);
    const host = makeSpriteHost();
    const result = await rebuildDriveEnv({ envId: ENV_ID, deps: makeRebuildDeps(store, host) });

    expect(result).toEqual({ ok: true, sandboxId: SANDBOX_ID });
    expect(host.calls.kill).toEqual([]);
  });

  it('should hand the provisioner the POST-teardown row, not the stale pre-teardown snapshot', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } }, nextInstanceId: () => 'inst-2' });
    const deps = makeRebuildDeps(store, host);
    const seen: Array<Date | null> = [];
    const ensure = deps.ensureSandbox;
    deps.ensureSandbox = async (row) => {
      seen.push(row.spriteTornDownAt);
      return ensure(row);
    };

    await rebuildDriveEnv({ envId: ENV_ID, deps });

    expect(seen).toEqual([NOW]);
  });

  it('given provisioning fails after the kill, should report it and leave the env machineless but intact', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ sandboxId: SANDBOX_ID, spriteInstanceId: 'inst-1' })]);
    const host = makeSpriteHost({ seed: { [SANDBOX_ID]: { instanceId: 'inst-1' } } });
    const result = await rebuildDriveEnv({
      envId: ENV_ID,
      deps: makeRebuildDeps(store, host, {
        ensureSandbox: async () => ({ ok: false, reason: 'provision_failed', detail: 'no capacity' }),
      }),
    });

    expect(result).toEqual({ ok: false, reason: 'provision_failed', detail: 'no capacity' });
    expect(store.rows.has(ENV_ID)).toBe(true);
    expect(store.rows.get(ENV_ID)?.spriteTornDownAt).toEqual(NOW);
  });

  it('given no such env, should answer not_found', async () => {
    const store = makeDriveEnvStore();
    const result = await rebuildDriveEnv({ envId: 'nope', deps: makeRebuildDeps(store, makeSpriteHost()) });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('ensureHomeDriveEnv', () => {
  const HOME_DRIVE = 'home-drive-1';
  const OWNER = 'owner-1';
  const deps = (store: ReturnType<typeof makeDriveEnvStore>, over: Partial<EnsureHomeDriveEnvDeps> = {}): EnsureHomeDriveEnvDeps => ({
    store: store.store,
    getDriveOrgPolicies: async () => null,
    now: () => NOW,
    ...over,
  });

  it('given an owner with no Home env, should mint one named "Home" in their Home drive without provisioning a Sprite', async () => {
    const store = makeDriveEnvStore();
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env).toMatchObject({ driveId: HOME_DRIVE, name: 'Home', isHome: true, createdBy: OWNER, sandboxId: null });
    expect(store.rows.size).toBe(1);
  });

  it('given the Home env already exists, should return it and mint nothing', async () => {
    const store = makeDriveEnvStore();
    const first = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    const second = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(first.ok && second.ok && second.env.id === first.env.id).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  it('given two first uses at once, should end with exactly one Home env', async () => {
    const store = makeDriveEnvStore();
    const [a, b] = await Promise.all([
      ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) }),
      ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) }),
    ]);
    expect(a.ok && b.ok && a.env.id === b.env.id).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  it('given the payer is at their env ceiling (or on the free tier), should still provide Home — it is not metered by the env cap', async () => {
    const store = makeDriveEnvStore();
    store.ownedEnvs.set(OWNER, 1_000);
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(result.ok).toBe(true);
  });

  it('given the user already made an env called "Home" in that drive, should adopt it as Home rather than fail on the name', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ id: 'mine', driveId: HOME_DRIVE, name: 'Home' })]);
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(result.ok && result.env.id === 'mine' && result.env.isHome).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  it('given an org policy that turns environments off, should refuse and mint nothing', async () => {
    const store = makeDriveEnvStore();
    const off = async () => ({ ...DEFAULT_ORG_POLICIES, persistentEnvironments: false });
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store, { getDriveOrgPolicies: off }) });
    expect(result).toMatchObject({ ok: false, reason: 'org_policy' });
    expect(store.rows.size).toBe(0);
  });

  it('given the user renamed Home, should keep returning it — the flag, not the name, makes it Home', async () => {
    const store = makeDriveEnvStore();
    const first = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    if (!first.ok) throw new Error('expected Home');
    await renameDriveEnv({ envId: first.env.id, name: 'my-box', deps: { store: store.store, now: () => NOW } });
    const again = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(again.ok && again.env).toMatchObject({ id: first.env.id, name: 'my-box', isHome: true });
  });

  it('given a delete of the Home env, should REFUSE it (even forced) and touch nothing — Rebuild is how Home is wiped, so its identity and createdAt stay stable', async () => {
    const store = makeDriveEnvStore();
    const host = makeSpriteHost();
    const first = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    if (!first.ok) throw new Error('expected Home');
    for (const force of [false, true]) {
      const deleted = await deleteDriveEnv({ envId: first.env.id, force, deps: makeDeleteDeps(store, host) });
      expect(deleted).toEqual({ ok: false, reason: 'is_home' });
    }
    expect(store.calls.deleteIfUnoccupied).toBe(0);
    expect(store.rows.get(first.env.id)).toMatchObject({ isHome: true, createdAt: first.env.createdAt });
  });

  it('given a LOCAL "Home" AND envs already named "Home sandbox" and "Home sandbox 2", should mint Home under the first free name — never fail the drive forever', async () => {
    const store = makeDriveEnvStore([
      makeEnvRecord({ id: 'laptop', driveId: HOME_DRIVE, name: 'Home', substrate: 'local' }),
      makeEnvRecord({ id: 'mine-1', driveId: HOME_DRIVE, name: 'Home sandbox' }),
      makeEnvRecord({ id: 'mine-2', driveId: HOME_DRIVE, name: 'Home sandbox 2' }),
    ]);
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(result.ok && result.env).toMatchObject({ name: 'Home sandbox 3', isHome: true, substrate: 'sprite' });
    expect(store.rows.size).toBe(4);
  });

  it('given a LOCAL env already named "Home", should mint Home beside it rather than adopt somebody\'s computer', async () => {
    const store = makeDriveEnvStore([makeEnvRecord({ id: 'laptop', driveId: HOME_DRIVE, name: 'Home', substrate: 'local' })]);
    const result = await ensureHomeDriveEnv({ homeDriveId: HOME_DRIVE, ownerId: OWNER, deps: deps(store) });
    expect(result.ok && result.env).toMatchObject({ name: 'Home sandbox', isHome: true, substrate: 'sprite' });
    expect(store.rows.get('laptop')?.isHome).toBe(false);
  });
});
