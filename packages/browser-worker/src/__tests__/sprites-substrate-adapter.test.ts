import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { createSpritesBrowserSubstrate, type SpriteHandle, type SpritesHost, type SpriteShell } from '../sprites-substrate-adapter.js';
import { browserMachineSpriteName } from '../browser-sprite-name.js';
import { isBrowserSubstrateBusy } from '../browser-substrate.js';

const MACHINE = `bwm_${'1'.repeat(40)}`;
const VERSION = 'f'.repeat(32);
const KEY = 'MCowBQYDK2VwAyEA' + 'A'.repeat(43) + '=';
const MIN = 60_000;
const RECLAIM = 12 * MIN;

type FakeSprite = {
  /** The worker the service runs, as its health check reports it. */
  worker: { sessionId: string; idleMs: number } | null;
  /** The worker runs but its health check does not answer. */
  silent: boolean;
  status: 'running' | 'warm' | 'cold';
  lease: string;
  /** When the lease was last written or the worker last instructed (the heartbeat), on the fake clock. */
  lastActivity: number;
  /** The session id the ended marker names, or '' when there is none. */
  ended: string;
  installed: boolean;
  profiles: number;
  policies: unknown[];
  launches: { cmd: string; args?: string[] }[];
  scripts: string[];
};

/**
 * A fake Sprites platform that interprets the adapter's scripts by what they
 * do: lease reads and compare-and-sets, the install, the profile wipe.
 */
const fakePlatform = ({ installFails = false } = {}) => {
  const sprites = new Map<string, FakeSprite>();
  const created: string[] = [];
  const deleted: string[] = [];
  let now = 1_000_000;
  const handle = (name: string): SpriteHandle => {
    const state = sprites.get(name)!;
    return {
      name,
      url: `https://${name}.sprites.test`,
      updateNetworkPolicy: async (policy) => void state.policies.push(policy),
      createService: async (_service, config) => {
        state.launches.push(config);
        const sessionArg = config.args?.find((arg) => arg.startsWith('BROWSER_SESSION_ID='));
        state.worker = { sessionId: sessionArg!.slice('BROWSER_SESSION_ID='.length), idleMs: 0 };
        state.silent = false;
        state.profiles = 1;
      },
      deleteService: async () => {
        state.worker = null;
      },
    };
  };
  const host: SpritesHost = {
    createSprite: async (name) => {
      if (sprites.has(name)) throw new Error('sprite already exists');
      created.push(name);
      sprites.set(name, { worker: null, silent: false, status: 'running', lease: '', lastActivity: now, ended: '', installed: false, profiles: 0, policies: [], launches: [], scripts: [] });
      return handle(name);
    },
    getSprite: async (name) => {
      if (!sprites.has(name)) throw new Error('sprite not found');
      return handle(name);
    },
    listSprites: async (prefix) => [...sprites.entries()].filter(([name]) => name.startsWith(prefix)).map(([name, state]) => ({ name, status: state.status })),
    deleteSprite: async (name) => {
      deleted.push(name);
      sprites.delete(name);
    },
  };
  const shell: SpriteShell = {
    run: async (name, script) => {
      const state = sprites.get(name)!;
      state.scripts.push(script);
      state.status = 'running';
      const ok = (stdout: string) => ({ exitCode: 0, stdout });
      if (script.includes('flock')) {
        const match = /if \[ "\$cur" = "([^"]*)" \](?: && \[ .* -ge (\d+) \])?; then (?:rm -f|printf '%s' "([^"]*)")/.exec(script)!;
        if (state.lease !== match[1]) return ok('lost\n');
        if (match[2] !== undefined && (now - state.lastActivity) / 1000 < Number(match[2])) return ok('lost\n');
        state.lease = match[3] ?? '';
        state.lastActivity = now;
        return ok('won\n');
      }
      if (script.startsWith("printf 'lease=")) return ok(`lease=${state.lease}\nended=${state.ended}\nquiet=${Math.floor((now - state.lastActivity) / 1000)}\n`);
      if (script.startsWith('test -f')) return ok(state.installed ? 'ready\n' : 'missing\n');
      if (script.startsWith('cat ') && script.includes('install.done')) {
        if (installFails) return ok('1\n');
        state.installed = true;
        return ok('0\n');
      }
      if (script.startsWith('pkill')) state.profiles = 0;
      if (script.startsWith('rm -f') && script.endsWith('worker-ended')) state.ended = '';
      return ok(script.includes('nohup') ? 'started\n' : '');
    },
    writeFile: async () => undefined,
  };
  const fetchImpl = (async (url: string | URL) => {
    const { hostname, pathname } = new URL(String(url));
    const state = sprites.get(hostname.replace('.sprites.test', ''));
    if (state === undefined || state.worker === null || state.silent) throw new Error('connection refused');
    if (pathname === '/healthz') return new Response(JSON.stringify({ ok: true, ...state.worker }), { status: 200 });
    state.lastActivity = now;
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
  return { sprites, created, deleted, host, shell, fetchImpl, advance: (ms: number) => void (now += ms), clock: () => now };
};

type Platform = ReturnType<typeof fakePlatform>;

const substrateOn = (platform: Platform, maxSlots = 2, shell: SpriteShell = platform.shell) =>
  createSpritesBrowserSubstrate({
    host: platform.host,
    shell,
    bundle: { code: new Uint8Array([1, 2, 3]), version: VERSION, playwrightVersion: '1.60.0' },
    token: 'org-token',
    fetchImpl: platform.fetchImpl,
    clock: platform.clock,
    sleep: async () => undefined,
    maxSlots,
    reclaimAfterIdleMs: RECLAIM,
  });

const spec = (sessionId: string, allowedOrigins: readonly string[] | null = null) => ({ sessionId, machineId: MACHINE, controlPublicKey: KEY, allowedOrigins });
const key = (sessionId: string) => ({ sessionId, machineId: MACHINE });
const slot = (n: number) => browserMachineSpriteName(MACHINE, n);
const holder = (platform: Platform, n: number) => platform.sprites.get(slot(n))!.lease.split(' ')[1] ?? '';
const outcome = (promise: Promise<{ sessionId: string }>) =>
  promise.then((session) => session.sessionId, (error: unknown) => (isBrowserSubstrateBusy(error) ? 'busy' : `failed: ${(error as Error).message.split(' (')[0]}`));

describe('createSpritesBrowserSubstrate', () => {
  it('installs the browser once per Sprite and keeps the emptied Sprite after the session', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform);
    await substrate.provision(spec('bws_one'));
    await substrate.destroy(key('bws_one'));
    const between = (({ worker, profiles, lease }) => ({ worker, profiles, lease }))(platform.sprites.get(slot(0))!);
    await substrate.provision(spec('bws_two'));
    const sprite = platform.sprites.get(slot(0))!;
    assert({
      given: 'two sessions of one agent, one after the other',
      should: 'create one Sprite, install once, leave it with no worker, profile or lease between sessions, and serve the second from it',
      actual: { created: platform.created, deleted: platform.deleted, installs: sprite.scripts.filter((script) => script.includes('nohup')).length, between, serving: sprite.worker?.sessionId, holder: holder(platform, 0) },
      expected: { created: [slot(0)], deleted: [], installs: 1, between: { worker: null, profiles: 0, lease: '' }, serving: 'bws_two', holder: 'bws_two' },
    });
  });

  it('gives a concurrent session its own Sprite, is idempotent for a live one, and refuses past the slot limit', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 2);
    await substrate.provision(spec('bws_a'));
    await substrate.provision(spec('bws_b'));
    const again = await substrate.provision(spec('bws_a'));
    const third = await outcome(substrate.provision(spec('bws_c')));
    assert({
      given: 'two live sessions of one agent with two slots, the first asked for again, then a third',
      should: 'run each in its own Sprite, return the first as is, and refuse the third without touching the others',
      actual: { created: platform.created, workers: [0, 1].map((n) => platform.sprites.get(slot(n))!.worker?.sessionId), again: again.sessionId, third },
      expected: { created: [slot(0), slot(1)], workers: ['bws_a', 'bws_b'], again: 'bws_a', third: 'busy' },
    });
  });

  it('never hands a held slot to another session while its session may be live', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 1);
    await substrate.provision(spec('bws_live'));
    const sprite = platform.sprites.get(slot(0))!;
    sprite.silent = true;
    const silent = await outcome(substrate.provision(spec('bws_next')));
    sprite.worker = null;
    const noWorkerYet = await outcome(substrate.provision(spec('bws_next')));
    assert({
      given: 'a held slot whose worker missed a health check, then one with no worker yet (an install or start under way)',
      should: 'be busy both times and leave the lease with the live session',
      actual: { silent, noWorkerYet, holder: holder(platform, 0) },
      expected: { silent: 'busy', noWorkerYet: 'busy', holder: 'bws_live' },
    });
  });

  it('reclaims a slot once its session is over: ended itself, or quiet past the reclaim time whether its worker answers or not', async () => {
    const results: string[] = [];
    for (const over of ['ended', 'idle', 'silent'] as const) {
      const platform = fakePlatform();
      const substrate = substrateOn(platform, 1);
      await substrate.provision(spec('bws_old'));
      const sprite = platform.sprites.get(slot(0))!;
      if (over === 'ended') sprite.ended = 'bws_old';
      if (over === 'idle') platform.advance(RECLAIM);
      if (over === 'silent') {
        sprite.silent = true;
        platform.advance(RECLAIM);
      }
      results.push(`${over}: ${await outcome(substrate.provision(spec('bws_new')))} ${sprite.ended === '' ? 'marker-cleared' : 'marker-left'} holder=${holder(platform, 0)}`);
    }
    assert({
      given: 'a slot whose session ended itself, one quiet 12 minutes, and one silent and quiet 12 minutes',
      should: 'claim each for the new session and clear the ended marker',
      actual: results,
      expected: ['ended: bws_new marker-cleared holder=bws_new', 'idle: bws_new marker-cleared holder=bws_new', 'silent: bws_new marker-cleared holder=bws_new'],
    });
  });

  it('keeps a long-running session that stays in use, even when its worker misses a health check', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 1);
    const live = await substrate.provision(spec('bws_long'));
    for (let minute = 0; minute < 30; minute += 5) {
      platform.advance(5 * MIN);
      await live.send({ method: 'POST', path: '/control', headers: {}, body: 'instruction' });
    }
    platform.sprites.get(slot(0))!.silent = true;
    const other = await outcome(substrate.provision(spec('bws_other')));
    const reaped = await substrate.reap!();
    assert({
      given: 'a session claimed 30 minutes ago and instructed every 5 minutes, whose worker then misses a health check',
      should: 'refuse another session as busy and reap nothing',
      actual: { other, reaped, holder: holder(platform, 0) },
      expected: { other: 'busy', reaped: 0, holder: 'bws_long' },
    });
  });

  it('ignores an ended marker that names a different session than the lease', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 1);
    await substrate.provision(spec('bws_new'));
    platform.sprites.get(slot(0))!.ended = 'bws_previous';
    assert({
      given: 'a late marker from the previous session written after the new session claimed the slot',
      should: 'keep the new session: another provision is busy',
      actual: await outcome(substrate.provision(spec('bws_other'))),
      expected: 'busy',
    });
  });

  it('lets exactly one of two racing claims take a free slot', async () => {
    const platform = fakePlatform();
    const a = substrateOn(platform, 1);
    await a.provision(spec('bws_first'));
    await a.destroy(key('bws_first'));
    const [one, two] = await Promise.all([outcome(a.provision(spec('bws_x'))), outcome(substrateOn(platform, 1).provision(spec('bws_y')))]);
    const winner = [one, two].find((result) => result !== 'busy');
    assert({
      given: 'two web instances provisioning different sessions onto one free slot at once',
      should: 'give the slot to one, call the other busy, and have the winner hold the lease and serve',
      actual: {
        busy: [one, two].filter((result) => result === 'busy').length,
        winnerIsOne: ['bws_x', 'bws_y'].includes(winner ?? ''),
        holder: holder(platform, 0) === winner,
        serving: platform.sprites.get(slot(0))!.worker?.sessionId === winner,
      },
      expected: { busy: 1, winnerIsOne: true, holder: true, serving: true },
    });
  });

  it('pins the session and wipes stale state before the worker starts, with nothing secret in its environment', async () => {
    const platform = fakePlatform();
    await substrateOn(platform).provision(spec('bws_pinned', ['https://accounts.example.com']));
    const sprite = platform.sprites.get(slot(0))!;
    const args = sprite.launches[0]?.args ?? [];
    const script = args[args.indexOf('-c') + 1] ?? '';
    assert({
      given: 'a session pinned to one origin on a fresh Sprite',
      should: 'wipe profiles and clear the ended marker, apply the pinned policy last, wipe again before node, idle when ended, and pass no token',
      actual: {
        wipedBeforeStart: sprite.scripts.some((s) => s.startsWith('pkill')),
        clearedMarker: sprite.scripts.some((s) => s.startsWith('rm -f') && s.endsWith('worker-ended')),
        lastPolicyPins: (sprite.policies[sprite.policies.length - 1] as { rules: { domain?: string; action?: string }[] }).rules.some((rule) => rule.domain === 'accounts.example.com' && rule.action === 'allow'),
        wipesFirst: script.indexOf('rm -rf') < script.indexOf('exec node'),
        idlesWhenEnded: script.startsWith('if [ "$(cat "$BROWSER_WORKER_ENDED_MARKER" 2>/dev/null)" = "$BROWSER_SESSION_ID" ]; then exec sleep infinity; fi'),
        noToken: !args.some((arg) => arg.includes('org-token')),
        pinned: args.includes('BROWSER_ALLOWED_ORIGINS=["https://accounts.example.com"]'),
      },
      expected: { wipedBeforeStart: true, clearedMarker: true, lastPolicyPins: true, wipesFirst: true, idlesWhenEnded: true, noToken: true, pinned: true },
    });
  });

  it('cleans up a failed claim: a created Sprite is deleted, a kept one is emptied and freed', async () => {
    const fresh = fakePlatform({ installFails: true });
    const freshOutcome = await outcome(substrateOn(fresh).provision(spec('bws_x')));
    const kept = fakePlatform();
    await substrateOn(kept, 1).provision(spec('bws_old'));
    const sprite = kept.sprites.get(slot(0))!;
    sprite.ended = 'bws_old';
    sprite.installed = false;
    const failingInstall: SpriteShell = {
      ...kept.shell,
      run: async (name, script) => (script.startsWith('cat ') && script.includes('install.done') ? { exitCode: 0, stdout: '1\n' } : kept.shell.run(name, script)),
    };
    const keptOutcome = await outcome(substrateOn(kept, 1, failingInstall).provision(spec('bws_new')));
    assert({
      given: 'an install that fails on a Sprite the claim created, and on a kept Sprite it reclaimed',
      should: 'delete the created Sprite; leave the kept one with no worker, no profile and no lease',
      actual: { freshOutcome, freshDeleted: fresh.deleted, freshLeft: fresh.sprites.size, keptOutcome, kept: { worker: sprite.worker, profiles: sprite.profiles, lease: sprite.lease } },
      expected: {
        freshOutcome: 'failed: browser install failed in its Sprite',
        freshDeleted: [slot(0)],
        freshLeft: 0,
        keptOutcome: 'failed: browser install failed in its Sprite',
        kept: { worker: null, profiles: 0, lease: '' },
      },
    });
  });

  it('finds and destroys a session by its key from any instance, and never a slot another session now holds', async () => {
    const platform = fakePlatform();
    await substrateOn(platform, 1).provision(spec('bws_far'));
    const elsewhere = substrateOn(platform, 1);
    const found = await elsewhere.find(key('bws_far'));
    const stranger = await elsewhere.find(key('bws_other'));
    await elsewhere.destroy(key('bws_other'));
    const untouched = platform.sprites.get(slot(0))!.worker?.sessionId;
    await elsewhere.destroy(key('bws_far'));
    const sprite = platform.sprites.get(slot(0))!;
    assert({
      given: 'a session provisioned on one instance, looked up and destroyed from another',
      should: 'find it, not find another session, leave it alone when another is destroyed, then empty and free its slot and keep the Sprite',
      actual: { found: found?.sessionId, stranger, untouched, after: { worker: sprite.worker, profiles: sprite.profiles, lease: sprite.lease }, kept: platform.sprites.has(slot(0)) },
      expected: { found: 'bws_far', stranger: null, untouched: 'bws_far', after: { worker: null, profiles: 0, lease: '' }, kept: true },
    });
  });

  it('reaps the slots of sessions no web process will end, and only those, asleep or not', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 2);
    await substrate.provision(spec('bws_orphan'));
    const live = await substrate.provision(spec('bws_live'));
    platform.advance(RECLAIM);
    await live.send({ method: 'POST', path: '/control', headers: {}, body: 'instruction' });
    platform.sprites.get(slot(0))!.status = 'cold';
    const emptied = await substrate.reap!();
    assert({
      given: 'a sleeping orphaned session quiet past the reclaim time, and a live one just instructed',
      should: 'wake and empty only the orphan',
      actual: { emptied, holders: [holder(platform, 0), holder(platform, 1)], profiles: [0, 1].map((n) => platform.sprites.get(slot(n))!.profiles) },
      expected: { emptied: 1, holders: ['', 'bws_live'], profiles: [0, 1] },
    });
  });

  it('does not reap a session that was instructed after the reaper looked', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 1);
    const live = await substrate.provision(spec('bws_late'));
    platform.advance(RECLAIM);
    const reapingShell: SpriteShell = {
      ...platform.shell,
      run: async (name, script) => {
        // The session is instructed between the reaper's read and its locked swap.
        if (script.includes('flock') && script.includes('"drain ')) await live.send({ method: 'POST', path: '/control', headers: {}, body: 'instruction' });
        return platform.shell.run(name, script);
      },
    };
    const emptied = await substrateOn(platform, 1, reapingShell).reap!();
    assert({
      given: 'a session quiet past the reclaim time that is instructed just before the reaper swaps its lease',
      should: 'leave it: the locked swap re-checks quiet time',
      actual: { emptied, holder: holder(platform, 0), worker: platform.sprites.get(slot(0))!.worker?.sessionId },
      expected: { emptied: 0, holder: 'bws_late', worker: 'bws_late' },
    });
  });
});
