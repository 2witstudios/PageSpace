/**
 * A browser context's signed-in state for ONE login's sites (slice 4c; ADR 0005 §10h) — the only code in the worker
 * that touches cookies or storage, and the only file the package's lint lets call `storageState`/`setStorageState`
 * (eslint.config.mjs names it). Adapter only.
 *
 * Neither direction ever handles the whole browser's state outside this module:
 * - `readSiteState` returns only what belongs to the given sites (`filterStorageStateToSites`): the identity
 *   provider, trackers and every other site the browser touched are dropped before the state leaves here.
 * - `writeSiteState` replaces only the given sites' part of the browser's state with a restored session
 *   (`mergeStorageState`): what the browser holds for any other site is kept as it was.
 *
 * What it reads goes, sealed, to the plane; what it writes came, sealed, from it. Neither the agent nor web sees it.
 */
import type { BrowserContext } from 'playwright-core';
import { filterStorageStateToSites, mergeStorageState, toWritableStorageState, type BrowserStorageState } from '@pagespace/lib/agent-accounts/password/session-state';

export async function readSiteState({ context, allowedOrigins }: { readonly context: BrowserContext; readonly allowedOrigins: readonly string[] }): Promise<BrowserStorageState> {
  const whole = await context.storageState();
  return filterStorageStateToSites({ state: whole, allowedOrigins }).state;
}

export async function writeSiteState({ context, state, allowedOrigins }: { readonly context: BrowserContext; readonly state: BrowserStorageState; readonly allowedOrigins: readonly string[] }): Promise<void> {
  // Only the sites' part of what is restored, whatever was sealed (the plane filtered it too).
  const restored = filterStorageStateToSites({ state, allowedOrigins }).state;
  const current = await context.storageState();
  const merged = mergeStorageState({ current, restored, allowedOrigins });
  await context.setStorageState(toWritableStorageState(merged));
}
