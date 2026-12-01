/** Reaching the instance that holds a machine's socket (M2): serve here, replay once to the holder, or say not connected — never loop. */
import { describe, expect, it } from 'vitest';
import { currentWebInstanceId, decideHolderRoute, replayToInstance, serializeHolderWrite } from '../instance-routing';

const base = { hasLocalSocket: false, holderInstanceId: 'abc123', selfInstanceId: 'def456', alreadyReplayed: false };

describe('decideHolderRoute', () => {
  it('given this instance holds the socket, should serve here whatever the stamp says', () => {
    expect(decideHolderRoute({ ...base, hasLocalSocket: true })).toEqual({ kind: 'local' });
  });

  it('given another instance is stamped as the holder, should replay there', () => {
    expect(decideHolderRoute(base)).toEqual({ kind: 'replay', instanceId: 'abc123' });
  });

  it.each([
    ['the request already arrived by replay (no loops)', { alreadyReplayed: true }],
    ['the stamp names THIS instance (its socket is gone)', { holderInstanceId: 'def456' }],
    ['there is no stamp', { holderInstanceId: null }],
    ['this deployment has no instance ids (single instance)', { selfInstanceId: null }],
  ])('given %s, should answer not_connected', (_label, over) => {
    expect(decideHolderRoute({ ...base, ...over })).toEqual({ kind: 'not_connected' });
  });
});

describe('currentWebInstanceId / replayToInstance', () => {
  it('should read FLY_MACHINE_ID, and nothing when it is unset or blank', () => {
    expect(currentWebInstanceId({ FLY_MACHINE_ID: '148e21' })).toBe('148e21');
    expect(currentWebInstanceId({})).toBeNull();
    expect(currentWebInstanceId({ FLY_MACHINE_ID: '  ' })).toBeNull();
  });

  it('should answer a fly-replay header for a well-formed id, and refuse to put anything else in a header', () => {
    expect(replayToInstance('148e21').headers.get('fly-replay')).toBe('instance=148e21');
    const bad = replayToInstance('x\r\nset-cookie: a=b');
    expect(bad.headers.get('fly-replay')).toBeNull();
    expect(bad.status).toBe(409);
  });
});

describe('serializeHolderWrite', () => {
  it('given a slow release started before a replacement socket\'s hello on this instance, should commit the hello AFTER it (so the stamp survives)', async () => {
    const order: string[] = [];
    let finishRelease: () => void = () => undefined;
    const release = serializeHolderWrite('env_1', () => new Promise<boolean>((resolve) => { finishRelease = () => { order.push('release'); resolve(true); }; }));
    const hello = serializeHolderWrite('env_1', async () => { order.push('hello'); return true; });
    await Promise.resolve();
    expect(order).toEqual([]);
    finishRelease();
    expect(await Promise.all([release, hello])).toEqual([true, true]);
    expect(order).toEqual(['release', 'hello']);
  });

  it('should keep going after a failed write, report each write\'s own outcome, and not hold one env\'s writes behind another\'s', async () => {
    const failing = serializeHolderWrite('env_2', async () => { throw new Error('db down'); });
    const after = serializeHolderWrite('env_2', async () => 'stamped');
    let finishOther: () => void = () => undefined;
    const blocked = serializeHolderWrite('env_3', () => new Promise<string>((resolve) => { finishOther = () => resolve('other'); }));
    await expect(failing).rejects.toThrow('db down');
    expect(await after).toBe('stamped');
    finishOther();
    expect(await blocked).toBe('other');
  });
});
