import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, test, expect, vi } from 'vitest';
import { REMOVE_SERVICE_WORKER_SCRIPT } from '@/lib/remove-service-worker';

const read = (path: string) => readFileSync(join(__dirname, '..', '..', path), 'utf8');

/** Runs public/sw.js as the browser would, over a Cache Storage already holding `stored`. */
function worker(stored: string[]) {
  const names = new Set(stored);
  const done: string[] = [];
  const caches = {
    keys: async () => [...names],
    delete: async (name: string) => {
      done.push(`delete ${name}`);
      return names.delete(name);
    },
  };
  const handlers: Record<string, (event: unknown) => void> = {};
  const self = {
    skipWaiting: vi.fn(),
    registration: { unregister: async () => void done.push('unregister') },
    addEventListener: (type: string, handler: (event: unknown) => void) => void (handlers[type] = handler),
  };
  runInNewContext(read('public/sw.js'), { self, caches });

  return {
    self,
    names,
    done,
    handled: Object.keys(handlers),
    fire: async (type: string) => {
      const waits: unknown[] = [];
      handlers[type]({ waitUntil: (wait: unknown) => void waits.push(wait) });
      await Promise.all(waits);
    },
  };
}

describe('service worker', () => {
  test('given an earlier worker, should take over at once, delete its caches and then unregister', async () => {
    const sw = worker(['pagespace-v3', 'pagespace-static-v3']);
    await sw.fire('install');
    expect(sw.self.skipWaiting).toHaveBeenCalled();
    await sw.fire('activate');
    expect([...sw.names]).toEqual([]);
    expect(sw.done).toEqual(['delete pagespace-v3', 'delete pagespace-static-v3', 'unregister']);
  });

  test('should answer no request', () => {
    expect(worker([]).handled).toEqual(['install', 'activate']);
  });
});

describe('removal script of the root layouts', () => {
  const run = (names: Set<string>, unregister: () => Promise<boolean>) => {
    const caches = { keys: async () => [...names], delete: async (name: string) => names.delete(name) };
    const navigator = { serviceWorker: { getRegistrations: async () => [{ unregister }, { unregister }] } };
    runInNewContext(REMOVE_SERVICE_WORKER_SCRIPT, { window: { caches }, caches, navigator });
  };

  test("should unregister every worker and delete the app's caches, leaving others", async () => {
    const names = new Set(['pagespace-v3', 'pagespace-static-v3', 'other']);
    const unregister = vi.fn(async () => true);
    run(names, unregister);
    await vi.waitFor(() => expect([...names]).toEqual(['other']));
    expect(unregister).toHaveBeenCalledTimes(2);
  });

  test('given a worker that cannot be unregistered, should still delete the caches', async () => {
    const names = new Set(['pagespace-v3']);
    run(names, () => Promise.reject(new Error('refused')));
    await vi.waitFor(() => expect([...names]).toEqual([]));
  });

  test('given a browser without workers or Cache Storage, should do nothing', () => {
    expect(() => runInNewContext(REMOVE_SERVICE_WORKER_SCRIPT, { window: {}, navigator: {} })).not.toThrow();
  });

  test.each(['(standalone)', '(imago)'])('should run in the %s root layout, with the nonce the CSP asks for', (group) => {
    expect(read(`src/app/${group}/layout.tsx`)).toContain(
      '<script nonce={nonce} dangerouslySetInnerHTML={{ __html: REMOVE_SERVICE_WORKER_SCRIPT }} />',
    );
  });
});
