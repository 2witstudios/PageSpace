import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { createSpritesBrowserSubstrate, type SpriteHandle, type SpritesHost, type SpriteShell } from '../sprites-substrate-adapter.js';
import { browserMachineSpriteName } from '../browser-sprite-name.js';
import { isBrowserSubstrateBusy } from '../browser-substrate.js';

const MACHINE = `bwm_${'1'.repeat(40)}`;
const VERSION = 'f'.repeat(32);
const KEY = 'MCowBQYDK2VwAyEA' + 'A'.repeat(43) + '=';

type FakeSprite = {
  worker: { sessionId: string; idleMs: number } | null;
  installed: boolean;
  services: string[];
  policies: unknown[];
  files: string[];
  scripts: string[];
};

/** A fake Sprites platform: Sprites by name, a worker per Sprite started from the service env. */
const fakePlatform = ({ installFails = false } = {}) => {
  const sprites = new Map<string, FakeSprite>();
  const created: string[] = [];
  const deleted: string[] = [];
  const handle = (name: string): SpriteHandle => {
    const state = sprites.get(name)!;
    return {
      name,
      url: `https://${name}.sprites.test`,
      updateNetworkPolicy: async (policy) => void state.policies.push(policy),
      createService: async (serviceName, config) => {
        state.services.push(serviceName);
        const sessionArg = config.args?.find((arg) => arg.startsWith('BROWSER_SESSION_ID='));
        state.worker = { sessionId: sessionArg!.slice('BROWSER_SESSION_ID='.length), idleMs: 0 };
      },
      deleteService: async () => {
        state.worker = null;
      },
    };
  };
  const host: SpritesHost = {
    createSprite: async (name) => {
      created.push(name);
      sprites.set(name, { worker: null, installed: false, services: [], policies: [], files: [], scripts: [] });
      return handle(name);
    },
    getSprite: async (name) => {
      if (!sprites.has(name)) throw new Error('sprite not found');
      return handle(name);
    },
    deleteSprite: async (name) => {
      deleted.push(name);
      sprites.delete(name);
    },
  };
  const shell: SpriteShell = {
    run: async (name, script) => {
      const state = sprites.get(name)!;
      state.scripts.push(script);
      if (script.startsWith('test -f')) return { exitCode: 0, stdout: state.installed ? 'ready\n' : 'missing\n' };
      if (script.startsWith('cat ') && script.includes('install.done')) {
        if (installFails) return { exitCode: 0, stdout: '1\n' };
        state.installed = true;
        return { exitCode: 0, stdout: '0\n' };
      }
      return { exitCode: 0, stdout: script.includes('nohup') ? 'started\n' : '' };
    },
    writeFile: async (name, path) => void sprites.get(name)!.files.push(path),
  };
  const fetchImpl = (async (url: string | URL) => {
    const { hostname, pathname } = new URL(String(url));
    const state = sprites.get(hostname.replace('.sprites.test', ''));
    if (state?.worker === null || state === undefined) throw new Error('connection refused');
    if (pathname === '/healthz') return new Response(JSON.stringify({ ok: true, ...state.worker }), { status: 200 });
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
  return { sprites, created, deleted, host, shell, fetchImpl };
};

const substrateOn = (platform: ReturnType<typeof fakePlatform>, maxSlots = 2) =>
  createSpritesBrowserSubstrate({
    host: platform.host,
    shell: platform.shell,
    bundle: { code: new Uint8Array([1, 2, 3]), version: VERSION, playwrightVersion: '1.60.0' },
    token: 'org-token',
    fetchImpl: platform.fetchImpl,
    sleep: async () => undefined,
    maxSlots,
  });

const spec = (sessionId: string) => ({ sessionId, machineId: MACHINE, controlPublicKey: KEY, allowedOrigins: null });
const slot = (n: number) => browserMachineSpriteName(MACHINE, n);

describe('createSpritesBrowserSubstrate', () => {
  it('installs the browser once per Sprite and keeps the Sprite after the session', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform);
    await substrate.provision(spec('bws_one'));
    await substrate.destroy({ sessionId: 'bws_one', machineId: MACHINE });
    await substrate.provision(spec('bws_two'));
    const sprite = platform.sprites.get(slot(0))!;
    assert({
      given: 'two sessions of one agent, one after the other',
      should: 'create one Sprite, install into it once, keep it, and serve the second session from it',
      actual: {
        created: platform.created,
        deleted: platform.deleted,
        installs: sprite.scripts.filter((script) => script.includes('nohup')).length,
        bundleWritten: sprite.files,
        serving: sprite.worker?.sessionId,
      },
      expected: {
        created: [slot(0)],
        deleted: [],
        installs: 1,
        bundleWritten: [`/home/sprite/.pagespace-browser/${VERSION}-r2/worker.mjs`],
        serving: 'bws_two',
      },
    });
  });

  it('runs a second concurrent session of the agent in its own Sprite, and refuses past the slot limit', async () => {
    const platform = fakePlatform();
    const substrate = substrateOn(platform, 2);
    await substrate.provision(spec('bws_a'));
    await substrate.provision(spec('bws_b'));
    const again = await substrate.provision(spec('bws_a'));
    const third = await substrate.provision(spec('bws_c')).then(() => 'provisioned', (error: unknown) => (isBrowserSubstrateBusy(error) ? 'busy' : 'other'));
    assert({
      given: 'two live sessions of one agent with two slots, the first asked for again, then a third',
      should: 'give each live session its own Sprite, return the first idempotently, and refuse the third without taking over',
      actual: {
        created: platform.created,
        workers: [platform.sprites.get(slot(0))!.worker?.sessionId, platform.sprites.get(slot(1))!.worker?.sessionId],
        again: again.sessionId,
        third,
      },
      expected: { created: [slot(0), slot(1)], workers: ['bws_a', 'bws_b'], again: 'bws_a', third: 'busy' },
    });
  });

  it('wipes stale state and pins the session before the worker starts, with nothing secret in its environment', async () => {
    const platform = fakePlatform();
    let launch: { cmd: string; args?: string[] } | null = null;
    const host: SpritesHost = {
      ...platform.host,
      getSprite: async (name) => {
        const sprite = await platform.host.getSprite(name);
        return { ...sprite, createService: async (service, config) => ((launch = config), sprite.createService(service, config)) };
      },
      createSprite: async (name, config) => {
        const sprite = await platform.host.createSprite(name, config);
        return { ...sprite, createService: async (service, config) => ((launch = config), sprite.createService(service, config)) };
      },
    };
    const bundle = { code: new Uint8Array(), version: VERSION, playwrightVersion: '1.60.0' };
    await createSpritesBrowserSubstrate({ host, shell: platform.shell, fetchImpl: platform.fetchImpl, sleep: async () => undefined, token: 'org-token', bundle }).provision({
      ...spec('bws_pinned'),
      allowedOrigins: ['https://accounts.example.com'],
    });
    const sprite = platform.sprites.get(slot(0))!;
    const args = (launch as { args?: string[] } | null)?.args ?? [];
    const script = args[args.indexOf('-c') + 1] ?? '';
    assert({
      given: 'a session pinned to one origin on a fresh Sprite',
      should: 'clear the ended marker, apply the pinned policy last, wipe the profile before node, and pass no token',
      actual: {
        clearedMarker: sprite.scripts.some((s) => s.startsWith('rm -f') && s.endsWith('worker-ended')),
        lastPolicyPins: JSON.stringify(sprite.policies[sprite.policies.length - 1]).includes('accounts.example.com'),
        wipesFirst: script.indexOf('rm -rf') < script.indexOf('exec node'),
        idlesWhenEnded: script.startsWith('if [ -e "$BROWSER_WORKER_ENDED_MARKER" ]; then exec sleep infinity; fi'),
        noToken: !args.some((arg) => arg.includes('org-token')),
        pinned: args.includes('BROWSER_ALLOWED_ORIGINS=["https://accounts.example.com"]'),
      },
      expected: { clearedMarker: true, lastPolicyPins: true, wipesFirst: true, idlesWhenEnded: true, noToken: true, pinned: true },
    });
  });

  it('deletes a Sprite it created when the install fails, so the next session starts clean', async () => {
    const platform = fakePlatform({ installFails: true });
    const substrate = substrateOn(platform);
    const outcome = await substrate.provision(spec('bws_x')).then(() => 'provisioned', (error: Error) => error.message.split(' (')[0]);
    assert({
      given: 'a fresh Sprite whose browser install exits non-zero',
      should: 'fail the provision and delete the Sprite',
      actual: { outcome, deleted: platform.deleted, left: platform.sprites.size },
      expected: { outcome: 'browser install failed in its Sprite', deleted: [slot(0)], left: 0 },
    });
  });

  it('finds a session by its key on any instance, and destroys only its worker', async () => {
    const platform = fakePlatform();
    await substrateOn(platform).provision(spec('bws_far'));
    const elsewhere = substrateOn(platform);
    const found = await elsewhere.find({ sessionId: 'bws_far', machineId: MACHINE });
    const stranger = await elsewhere.find({ sessionId: 'bws_other', machineId: MACHINE });
    await elsewhere.destroy({ sessionId: 'bws_other', machineId: MACHINE });
    const untouched = platform.sprites.get(slot(0))!.worker?.sessionId;
    await elsewhere.destroy({ sessionId: 'bws_far', machineId: MACHINE });
    const wiped = platform.sprites.get(slot(0))!.scripts.some((script) => script.includes('rm -rf -- /home/sprite/.pagespace-browser/profiles'));
    assert({
      given: 'a session provisioned by one instance, looked up and destroyed from another',
      should: 'find it, not find a different session, leave it alone when another session is destroyed, then remove its worker, wipe the profiles and keep the Sprite',
      actual: { found: found?.sessionId, stranger, untouched, worker: platform.sprites.get(slot(0))!.worker, wiped, kept: platform.sprites.has(slot(0)) },
      expected: { found: 'bws_far', stranger: null, untouched: 'bws_far', worker: null, wiped: true, kept: true },
    });
  });
});
