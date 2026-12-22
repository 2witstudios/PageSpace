import { describe, it, expect } from 'vitest';
import { proxyTargets, targetFor } from '../e2e-proxy-routes';

/**
 * The e2e proxy is the production edge in miniature: one origin, split by path. A wrong rule
 * does not fail loudly — the socket would silently miss realtime — so the split is pinned here.
 */

const targets = { web: new URL('http://127.0.0.1:3100'), realtime: new URL('http://127.0.0.1:3001') };

describe('targetFor', () => {
  it('sends Imago, sign-in, the API and everything else to web, which serves them all', () => {
    for (const url of ['/', undefined, '/imago', '/imago/drive-1/files?x=1', '/auth/signin?next=%2Fimago', '/api/auth/csrf']) {
      expect(targetFor(url, targets)).toBe(targets.web);
    }
  });

  it('sends socket.io to realtime', () => {
    expect(targetFor('/socket.io/?EIO=4&transport=polling', targets)).toBe(targets.realtime);
  });
});

describe('proxyTargets', () => {
  it('reads the targets from the environment', () => {
    expect(proxyTargets({ E2E_WEB_TARGET: 'http://127.0.0.1:4100', E2E_REALTIME_TARGET: 'http://127.0.0.1:4001' })).toEqual({
      web: new URL('http://127.0.0.1:4100'),
      realtime: new URL('http://127.0.0.1:4001'),
    });
  });

  it("defaults to the ports CI's e2e job uses", () => {
    expect(proxyTargets({})).toEqual(targets);
  });
});
