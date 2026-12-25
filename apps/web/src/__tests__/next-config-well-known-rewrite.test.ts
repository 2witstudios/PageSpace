import { describe, it, expect } from 'vitest';

describe('next.config rewrites — RFC 8414 discovery URL', () => {
  it('rewrites /.well-known/oauth-authorization-server via beforeFiles (afterFiles never fires — the namespace is prerendered as 404)', async () => {
    const { nextConfig } = await import('../../next.config');

    const rewrites = await nextConfig.rewrites?.();

    // MUST be a beforeFiles rewrite. Because public/.well-known/ exists, Next
    // treats /.well-known/* as a static namespace and prerenders a 404 for it;
    // an afterFiles rewrite runs after that filesystem check and never fires
    // (observed in prod: /.well-known/... returned a cached 404). beforeFiles
    // runs before the filesystem/prerender lookup, so the rewrite wins.
    const beforeFiles = Array.isArray(rewrites) ? [] : (rewrites?.beforeFiles ?? []);
    expect(beforeFiles).toContainEqual({
      source: '/.well-known/oauth-authorization-server',
      destination: '/api/well-known/oauth-authorization-server',
    });
  });
});

describe('next.config rewrites — /auth.md (ADR 0008 Decision 12)', () => {
  it('rewrites /auth.md to the routable handler via beforeFiles, from the same list middleware uses', async () => {
    const { nextConfig } = await import('../../next.config');
    const rewrites = await nextConfig.rewrites?.();
    const beforeFiles = Array.isArray(rewrites) ? [] : (rewrites?.beforeFiles ?? []);
    expect(beforeFiles).toContainEqual({ source: '/auth.md', destination: '/api/well-known/auth-md' });
  });
});

describe('next.config rewrites — agent-sessions → agent-workspaces compat alias', () => {
  it('aliases the pre-rename API paths via afterFiles, so a stale browser bundle keeps working through the deploy', async () => {
    const { nextConfig } = await import('../../next.config');

    const rewrites = await nextConfig.rewrites?.();
    const afterFiles = Array.isArray(rewrites) ? [] : (rewrites?.afterFiles ?? []);

    // afterFiles, NOT beforeFiles: the real /api/agent-workspaces/** handlers
    // must win on their own paths, and this only catches requests that would
    // otherwise 404.
    // The SOURCE is the old spelling on both rules — that is the whole point
    // of a compat alias. This one used to read agent-workspaces →
    // agent-workspaces, a rewrite to itself that aliased nothing, and this
    // assertion pinned the typo in place.
    expect(afterFiles).toContainEqual({
      source: '/api/agent-sessions',
      destination: '/api/agent-workspaces',
    });
    expect(afterFiles).toContainEqual({
      source: '/api/agent-sessions/:path*',
      destination: '/api/agent-workspaces/:path*',
    });
  });
});

// CHAT-4 — Next clones every request body middleware could see and cuts the clone at
// `middlewareClientMaxBodySize` (10MB unset); the route then reads the CUT stream. Production
// chat bodies of 10–25MB arrived as "Unterminated string in JSON". The clone limit is the chat
// routes' own limit, from the one constant both read.
describe('next.config — middleware body clone limit (CHAT-4)', () => {
  it('raises the middleware body clone limit to the chat routes\' limit', async () => {
    const { nextConfig } = await import('../../next.config');
    const { CHAT_MAX_BODY_BYTES } = await import('../lib/ai/chat-pipeline/chat-body-limit');

    expect(nextConfig.experimental?.middlewareClientMaxBodySize).toBe(CHAT_MAX_BODY_BYTES);
  });
});

describe('next.config start-up', () => {
  it('does not load every route at start: that blocks the server, and its first database connection, for the whole load', async () => {
    const { nextConfig } = await import('../../next.config');
    expect(nextConfig.experimental?.preloadEntriesOnStart).toBe(false);
  });
});
