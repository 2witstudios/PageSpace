/**
 * Deployment mode detection utilities (client-side).
 *
 * NEXT_PUBLIC_DEPLOYMENT_MODE is inlined at build time by Next.js, so it only covers images built
 * for one mode (self-host). Tenants run the published image, built with no mode: there the root
 * layouts serve the server's runtime mode as <html data-deployment-mode> and the browser reads it.
 * For server-side code, import from '@pagespace/lib/deployment-mode' instead.
 *
 * Build-time env var audit (Epic 2):
 * - NEXT_PUBLIC_APP_URL: Only used in server-side route handlers and packages/lib.
 *   No client-side .tsx components reference it directly.
 *   Server-side usage is acceptable since it reads at runtime, not inlined client-side.
 * - NEXT_PUBLIC_REALTIME_URL: Socket store falls back to same-origin when undefined,
 *   so this var is optional for builds routing /socket.io through Traefik.
 */

function currentMode(): string | undefined {
  if (process.env.NEXT_PUBLIC_DEPLOYMENT_MODE) return process.env.NEXT_PUBLIC_DEPLOYMENT_MODE;
  // Server render of a client component: the value the layout stamps, so hydration agrees.
  if (typeof document === 'undefined') return process.env.DEPLOYMENT_MODE;
  return document.documentElement.dataset.deploymentMode;
}

export function isOnPrem(): boolean {
  return currentMode() === 'onprem';
}

export function isTenantMode(): boolean {
  return currentMode() === 'tenant';
}

export function isCloud(): boolean {
  return !isOnPrem() && !isTenantMode();
}

export function isBillingEnabled(): boolean {
  return isCloud();
}

import type { DeploymentMode } from '@pagespace/lib/consent';

/** Client-side deployment mode as a discriminated value (defaults to cloud). */
export function getDeploymentMode(): DeploymentMode {
  if (isOnPrem()) return 'onprem';
  if (isTenantMode()) return 'tenant';
  return 'cloud';
}
