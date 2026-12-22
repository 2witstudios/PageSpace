/**
 * How the e2e proxy (support/e2e-proxy.ts) splits its one origin, as the production edge does:
 * `/socket.io` to realtime, everything else (Imago at /imago, sign-in and /api included) to web.
 * Pure, so the split is unit-tested without opening a port.
 */

export interface ProxyTargets {
  web: URL;
  realtime: URL;
}

export const targetFor = (url: string | undefined, targets: ProxyTargets): URL =>
  (url ?? '/').startsWith('/socket.io') ? targets.realtime : targets.web;

export const proxyTargets = (env: Record<string, string | undefined>): ProxyTargets => ({
  web: new URL(env.E2E_WEB_TARGET ?? 'http://127.0.0.1:3100'),
  realtime: new URL(env.E2E_REALTIME_TARGET ?? 'http://127.0.0.1:3001'),
});
