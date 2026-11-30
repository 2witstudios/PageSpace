/**
 * A browser context's signed-in state for ONE login's sites (slice 4c; ADR 0005 §10h) — the only code in the worker
 * that touches cookies or storage, and the only file the package's lint lets call `storageState`, `cookies`,
 * `clearCookies` and `addCookies` (eslint.config.mjs names it). Adapter only.
 *
 * Neither direction ever handles another site's state:
 * - `readSiteState` returns only what belongs to the given sites (`filterStorageStateToSites`): the identity
 *   provider, trackers and every other site the browser touched are dropped before the state leaves here.
 * - `writeSiteState` touches only the given sites. Their own cookies are cleared (by name, domain and path) and the
 *   restored ones added; their localStorage is written in their own origin. Nothing of any other site — its cookies,
 *   localStorage, IndexedDB, origin-private files, credentials — is read, cleared or rewritten. (Playwright's
 *   `setStorageState` is not used: it clears every origin's storage, and blocks on any open database connection.)
 *
 * What it reads goes, sealed, to the plane; what it writes came, sealed, from it. Neither the agent nor web sees it.
 */
import type { BrowserContext, Page } from 'playwright-core';
import { cookieBelongsToSites, filterStorageStateToSites, toWritableStorageState, type BrowserStorageState } from '@pagespace/lib/agent-accounts/password/session-state';

const WRITE_TIMEOUT_MS = 10_000;
const DONE_TITLE = 'pagespace-storage-restored';

export async function readSiteState({ context, allowedOrigins }: { readonly context: BrowserContext; readonly allowedOrigins: readonly string[] }): Promise<BrowserStorageState> {
  const whole = await context.storageState();
  return filterStorageStateToSites({ state: whole, allowedOrigins }).state;
}

/**
 * The document served (never fetched) for a site's own origin to write its localStorage: a fixed script reading the
 * entries from an inert JSON block. `<` is escaped, so no stored value can close the block or open markup.
 */
export function localStorageWriterHtml(entries: readonly { readonly name: string; readonly value: string }[]): string {
  const data = JSON.stringify(entries.map((item) => [item.name, item.value])).replace(/</g, '\\u003c');
  return `<!doctype html><title>restoring</title><script id="ps-state" type="application/json">${data}</script><script>(function(){var d=JSON.parse(document.getElementById('ps-state').textContent);localStorage.clear();for(var i=0;i<d.length;i++)localStorage.setItem(d[i][0],d[i][1]);document.title='${DONE_TITLE}';})()</script>`;
}

export async function writeSiteState({ context, page, state, allowedOrigins }: { readonly context: BrowserContext; readonly page: Page; readonly state: BrowserStorageState; readonly allowedOrigins: readonly string[] }): Promise<void> {
  // Only the sites' part of what is restored, whatever was sealed (the plane filtered it too).
  const restored = toWritableStorageState(filterStorageStateToSites({ state, allowedOrigins }).state);
  for (const cookie of await context.cookies()) {
    if (cookieBelongsToSites({ domain: cookie.domain, allowedOrigins })) await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
  }
  if (restored.cookies.length > 0) await context.addCookies(restored.cookies);
  for (const entry of restored.origins) {
    // One navigation of the agent's own tab to the site's origin, answered here (`fulfill`, no network): the
    // document runs only in that origin and writes only its localStorage. The caller then opens the site for real.
    const url = `${new URL(entry.origin).origin}/`;
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: localStorageWriterHtml(entry.localStorage) }), { times: 1 });
    try {
      await page.goto(url, { waitUntil: 'load', timeout: WRITE_TIMEOUT_MS });
      if ((await page.title()) !== DONE_TITLE) throw new Error('the stored values were not written');
    } finally {
      await page.unroute(url).catch(() => undefined);
    }
  }
}
