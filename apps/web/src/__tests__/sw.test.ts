import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, test, expect, vi } from 'vitest';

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

describe('layout script for caches of earlier versions', () => {
  const script = /__html: `\s*(if \('caches' in window\)[\s\S]*?)`,/.exec(read('src/app/(classic)/layout.tsx'))![1];

  test("should delete the app's caches and leave others", async () => {
    const names = new Set(['pagespace-v3', 'pagespace-static-v3', 'other']);
    const caches = { keys: async () => [...names], delete: async (name: string) => names.delete(name) };
    runInNewContext(script, { window: { caches }, caches });
    await vi.waitFor(() => expect([...names]).toEqual(['other']));
  });

  test('given a browser without Cache Storage, should do nothing', () => {
    expect(() => runInNewContext(script, { window: {} })).not.toThrow();
  });
});
