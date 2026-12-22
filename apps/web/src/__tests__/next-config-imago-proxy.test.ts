import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadConfig = async () => (await import('../../next.config')).nextConfig;

const afterFiles = async () => {
  const rewrites = await (await loadConfig()).rewrites?.();
  return Array.isArray(rewrites) ? [] : (rewrites?.afterFiles ?? []);
};

describe('next.config: /imago on web\'s own origin (IMX-2.4)', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it('given IMAGO_PROXY_ORIGIN, should proxy /imago and everything under it, path unchanged', async () => {
    vi.stubEnv('IMAGO_PROXY_ORIGIN', 'http://imago:3006/');
    const rules = await afterFiles();
    expect(rules).toContainEqual({ source: '/imago', destination: 'http://imago:3006/imago' });
    expect(rules).toContainEqual({ source: '/imago/:path*', destination: 'http://imago:3006/imago/:path*' });
  });

  it('given it, should inline it for the middleware, so the build that proxies is the build that steps aside', async () => {
    vi.stubEnv('IMAGO_PROXY_ORIGIN', 'http://imago:3006');
    expect((await loadConfig()).env).toMatchObject({ IMAGO_PROXY_ORIGIN: 'http://imago:3006' });
  });

  it('given none (cloud and tenant images), should not proxy /imago', async () => {
    vi.stubEnv('IMAGO_PROXY_ORIGIN', '');
    expect((await afterFiles()).filter((rule) => rule.source.startsWith('/imago'))).toEqual([]);
  });

  it.each(['imago:3006', 'ftp://imago', 'not a url'])('given %s, should fail the build', async (value) => {
    vi.stubEnv('IMAGO_PROXY_ORIGIN', value);
    await expect(loadConfig()).rejects.toThrow('IMAGO_PROXY_ORIGIN');
  });
});
