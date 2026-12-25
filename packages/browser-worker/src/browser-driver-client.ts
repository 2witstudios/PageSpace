/**
 * The browser driver — the ONLY code that talks to Chromium, and the only
 * CDP client it has (S3 §3.1). Adapter only: it performs typed operations
 * and returns data; every decision about whether to perform them, and
 * whether their results may leave the worker, is made by the pure modules
 * the worker (`browser-control-worker.ts`) calls first.
 *
 * What it guarantees by construction:
 *  - CDP over a PIPE. Playwright launches Chromium with
 *    `--remote-debugging-pipe`; no debugging port exists for anything on the
 *    host to connect to. The integration suite asserts the process holds no
 *    listening TCP socket.
 *  - One throwaway profile per context: `profileDir` is created by the
 *    worker (mode 0700) and removed by `close`. A restart is a new directory.
 *  - Every connection through the worker's egress proxy, loopback included
 *    (`<-loopback>`), with QUIC off and WebRTC limited to proxied UDP (none),
 *    so nothing leaves the browser around the proxy.
 *  - No downloads, service workers blocked, dialogs dismissed.
 *  - Elements are reached by snapshot ref (`aria-ref=`), never a selector
 *    the caller writes, and nothing is evaluated in the page. The package's
 *    lint config refuses the Playwright methods that would do either.
 *  - Once this browser has typed a login, no picture of a page shows it: a
 *    screenshot (the agent's or the live pane's) paints over every input,
 *    textarea, editable region and frame, and is refused outright while any
 *    filled value is visible as page text — a "show password" toggle, a value
 *    copied into the page. Text the agent reads is scrubbed by the worker.
 *  - A website login (`login`, slice 4) is found by the driver's OWN fixed
 *    selectors in the MAIN frame only (a login form inside an iframe is
 *    another document, possibly another site's) and typed through element
 *    HANDLES. Playwright's `fill` selects the handle's field and then types
 *    through the PAGE's keyboard, so from a step's first keystroke until its
 *    submit every main-frame navigation is cancelled (`page.route`), and after
 *    each field the value must be
 *    in that very field on a page still on the account's sites — anything
 *    else stops the login. Before every field and before submitting,
 *    `decideFillOrigin` is asked about the page's CURRENT top-level URL and
 *    every place the field's form could submit to.
 */
import { rm } from 'node:fs/promises';
import { chromium, type BrowserContext, type ElementHandle, type Frame, type Page, type Route } from 'playwright-core';
import type { BrowserControlResponse, BrowserOperation, BrowserOperationResult, LoginFilled, PageSummary } from './browser-operation.ts';
import { decideFillOrigin, type FillOriginRefusal, type FillStep } from '@pagespace/lib/agent-accounts/password/decide-fill-origin';
import { codeAt, type TotpCode } from '@pagespace/lib/agent-accounts/password/totp';
import { fillKnownValues } from '@pagespace/lib/agent-accounts/password/redact-fill-secrets';
import type { HumanInput } from './control-instruction.ts';
import { sessionKnownValues, siteStateChanged, type BrowserStorageState } from '@pagespace/lib/agent-accounts/password/session-state';
import { readSiteState, writeSiteState } from './browser-site-state.ts';

export type BrowserDriverOptions = {
  readonly profileDir: string;
  readonly proxyUrl: string;
  readonly executablePath?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  /** Tests only, for a site on a self-signed certificate; the worker never sets it. */
  readonly ignoreHttpsErrors?: boolean;
};

export type BrowserFrame = {
  readonly image: { readonly mediaType: 'image/jpeg'; readonly base64: string };
  readonly page: PageSummary | null;
};

/** An opened website login, for the one `login` operation it was sealed for. */
export type LoginFill = {
  readonly origin: string;
  readonly allowedOrigins: readonly string[];
  readonly username: string;
  readonly password: string;
  readonly totp: readonly TotpCode[];
  readonly clock: () => number;
};

/** An opened saved sign-in, for the one `restore` operation it was sealed for. */
export type SessionRestore = { readonly origin: string; readonly allowedOrigins: readonly string[]; readonly state: BrowserStorageState };

export type BrowserDriver = {
  readonly run: (operation: BrowserOperation) => Promise<BrowserControlResponse>;
  readonly login: (fill: LoginFill) => Promise<BrowserControlResponse>;
  /** Put a saved sign-in into this context (its sites only), then open its site. */
  readonly restoreSession: (restore: SessionRestore) => Promise<BrowserControlResponse>;
  /** This context's signed-in state for these sites only; null when it cannot be read. */
  readonly captureSiteState: (allowedOrigins: readonly string[]) => Promise<BrowserStorageState | null>;
  readonly frame: () => Promise<BrowserFrame>;
  readonly humanInput: (input: HumanInput) => Promise<void>;
  readonly close: () => Promise<void>;
};

/** Accessibility snapshots are bounded before they leave (S3 §8, G4 read-side bound). */
export const MAX_SNAPSHOT_CHARS = 40_000;
const ACTION_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SCREENSHOT_QUALITY = 60;
const TITLE_TIMEOUT_MS = 2_000;

/** A page that spins its main thread can hang even `title()`; answer '' rather than wait. */
const titleOf = (page: Page): Promise<string> =>
  Promise.race([page.title().catch(() => ''), new Promise<string>((done) => setTimeout(() => done(''), TITLE_TIMEOUT_MS).unref())]);

const CHROMIUM_ARGS: readonly string[] = [
  '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync',
  '--no-first-run',
  '--password-store=basic',
];

/** How long a submitted sign-in may take to settle before it is judged (slice 4c). */
const SIGN_IN_SETTLE_MS = 5_000;
/** How long a two-step sign-in may take to show its next field. */
const LOGIN_STEP_TIMEOUT_MS = 10_000;
const NOT_A_SECRET_FIELD = ':not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"])';
const PASSWORD_SELECTOR = 'input[type="password"]:visible';
/** In order of how sure each is to be the username field. */
const USERNAME_SELECTORS: readonly string[] = [
  'input[autocomplete~="username"]:visible',
  'input[type="email"]:visible',
  'input[autocomplete~="email"]:visible',
  ...['name*="user" i', 'id*="user" i', 'name*="login" i', 'id*="login" i', 'name*="email" i', 'id*="email" i'].map((attribute) => `input[${attribute}]${NOT_A_SECRET_FIELD}:visible`),
  'input[type="text"]:not([autocomplete="one-time-code"]):visible',
  'input:not([type]):not([autocomplete="one-time-code"]):visible',
];
const TOTP_SELECTOR = [
  'input[autocomplete="one-time-code"]',
  ...['name*="otp" i', 'id*="otp" i', 'name*="totp" i', 'name*="2fa" i', 'name*="mfa" i', 'name*="code" i'].map((attribute) => `input[${attribute}]${NOT_A_SECRET_FIELD}`),
  'input[inputmode="numeric"]',
]
  .map((selector) => `${selector}:visible`)
  .join(', ');

const CODE_EXPIRED_DETAIL =
  'The site asked for an authenticator code, but none this login carried is valid now (the browser’s clock may differ from PageSpace’s). The password was submitted; call browser_login again on the code page to enter a fresh code.';

const ORIGIN_DETAIL: Readonly<Record<FillOriginRefusal, string>> = {
  page_origin_not_allowed: 'The page is not on one of this login’s sites (it may have redirected elsewhere), so the login stopped.',
  page_origin_not_approved: 'The page is not on the site this login was approved for, so the login stopped.',
  form_target_not_allowed: 'The login form would send the password to a site this login is not for, so the login stopped.',
};

/** What a screenshot paints over once a login has been typed: anything that can hold or show a typed value. */
const MASKED_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), iframe, frame, embed, object';
/** Below this a value is not a secret that can be recognised in text (`redactKnownValues`). */
const MIN_SHOWN_LENGTH = 4;

const refused = (
  reason: 'element-not-found' | 'tab-not-found' | 'navigation-denied' | 'operation-failed' | 'origin-not-allowed' | 'login-form-not-found' | 'credential-unavailable' | 'observation-suppressed' | 'signed-out',
  detail: string,
): BrowserControlResponse => ({
  ok: false,
  refusal: { reason, detail },
});

const errorText = (error: unknown): string => (error instanceof Error ? error.message.split('\n')[0] : String(error));

/**
 * Delete a closed browser's profile. Playwright's close waits for Chromium's main process, not for
 * its helpers, and one can still be writing here (a cache, `Shared Dictionary`) for a moment after:
 * a single pass then fails with ENOTEMPTY. Retries for about 5 s, inside the worker's close deadline.
 */
export const removeProfile = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

export const createBrowserDriver = async ({
  profileDir,
  proxyUrl,
  executablePath,
  viewport = { width: 1280, height: 800 },
  ignoreHttpsErrors = false,
}: BrowserDriverOptions): Promise<BrowserDriver> => {
  const context: BrowserContext = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    executablePath,
    proxy: { server: proxyUrl, bypass: '<-loopback>' },
    acceptDownloads: false,
    serviceWorkers: 'block',
    ignoreHTTPSErrors: ignoreHttpsErrors,
    viewport,
    args: [...CHROMIUM_ARGS],
  });

  const tabIds = new WeakMap<Page, string>();
  let nextTab = 1;
  let active: Page | null = null;

  const track = (page: Page): void => {
    tabIds.set(page, `tab-${nextTab}`);
    nextTab += 1;
    active = page;
    page.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));
    page.on('close', () => {
      if (active === page) active = context.pages().find((other) => other !== page) ?? null;
    });
  };
  context.pages().forEach(track);
  context.on('page', track);

  const activePage = async (): Promise<Page> => active ?? (await context.newPage());

  const summarize = async (page: Page): Promise<PageSummary> => ({
    tabId: tabIds.get(page) ?? 'tab-unknown',
    url: page.url(),
    title: await titleOf(page),
  });

  const findTab = (tabId: string): Page | null => context.pages().find((page) => tabIds.get(page) === tabId) ?? null;

  /** Every spelling of every login typed in THIS browser context; the context (and this driver) ends with them. */
  const typedValues: string[] = [];

  /**
   * Is any typed value VISIBLE on the page right now: as rendered text, or as the value of a field that does not mask
   * it (a password field switched to `type=text` by a "show password" toggle)? Every frame. A masked password field's
   * own value does not count, since it paints as dots. (The aria snapshot cannot tell the two apart: it prints a
   * password field's value in clear, which is why `browser_read` is scrubbed by the worker and this check reads the page.)
   */
  const showsTypedValue = async (page: Page): Promise<boolean> => {
    if (typedValues.length === 0) return false;
    const hit = (text: string) => typedValues.some((value) => value.length >= MIN_SHOWN_LENGTH && text.includes(value));
    for (const frame of page.frames()) {
      const text = await frame.locator('body').innerText({ timeout: ACTION_TIMEOUT_MS }).catch(() => '');
      if (hit(text)) return true;
      const fields = await frame.$$('input:not([type="password"]):not([type="hidden"]), textarea').catch(() => []);
      for (const field of fields) {
        if (hit(await field.inputValue({ timeout: ACTION_TIMEOUT_MS }).catch(() => ''))) return true;
      }
    }
    return false;
  };

  const screenshot = async (page: Page): Promise<{ readonly image: { readonly mediaType: 'image/jpeg'; readonly base64: string }; readonly masked: boolean }> => {
    const masked = typedValues.length > 0;
    const bytes = await page.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY, ...(masked ? { mask: [page.locator(MASKED_SELECTOR)] } : {}) });
    return { image: { mediaType: 'image/jpeg', base64: bytes.toString('base64') }, masked };
  };

  const SHOWN_DETAIL = 'The page shows a password this browser filled in, so no screenshot was taken. Use browser_read instead.';

  const navigate = async (page: Page, url: string): Promise<BrowserControlResponse | null> => {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
      return null;
    } catch (error) {
      return refused('navigation-denied', errorText(error));
    }
  };

  const ok = (result: BrowserOperationResult): BrowserControlResponse => ({ ok: true, result });

  const run = async (operation: BrowserOperation): Promise<BrowserControlResponse> => {
    const page = await activePage();
    try {
      switch (operation.kind) {
        case 'navigate': {
          const failure = await navigate(page, operation.url);
          return failure ?? ok({ kind: 'navigate', page: await summarize(page) });
        }
        case 'click': {
          const target = page.locator(`aria-ref=${operation.ref}`);
          if ((await target.count()) === 0) return refused('element-not-found', `No element with ref ${operation.ref}; take a fresh browser_read`);
          await target.click({ timeout: ACTION_TIMEOUT_MS });
          await page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
          return ok({ kind: 'click', page: await summarize(page) });
        }
        case 'type': {
          const target = page.locator(`aria-ref=${operation.ref}`);
          if ((await target.count()) === 0) return refused('element-not-found', `No element with ref ${operation.ref}; take a fresh browser_read`);
          await target.fill(operation.text, { timeout: ACTION_TIMEOUT_MS });
          if (operation.submit) {
            await target.press('Enter', { timeout: ACTION_TIMEOUT_MS });
            await page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
          }
          return ok({ kind: 'type', page: await summarize(page) });
        }
        case 'read': {
          const snapshot = await page.ariaSnapshot({ mode: 'ai', timeout: ACTION_TIMEOUT_MS });
          const truncated = snapshot.length > MAX_SNAPSHOT_CHARS;
          return ok({ kind: 'read', page: await summarize(page), snapshot: truncated ? snapshot.slice(0, MAX_SNAPSHOT_CHARS) : snapshot, truncated });
        }
        case 'screenshot': {
          if (await showsTypedValue(page)) return refused('observation-suppressed', SHOWN_DETAIL);
          const shot = await screenshot(page);
          // Checked again AFTER capture: page script that showed a value between the first check and the capture
          // (and still shows it) withholds the picture. Script that shows and hides it inside that window is ADR §10f.
          if (await showsTypedValue(page)) return refused('observation-suppressed', SHOWN_DETAIL);
          return ok({ kind: 'screenshot', page: await summarize(page), image: shot.image, masked: shot.masked });
        }
        case 'tabs': {
          if (operation.action === 'open') {
            const previous = active;
            const opened = await context.newPage();
            const failure = await navigate(opened, operation.url);
            if (failure !== null) {
              // A refused or failed open leaves no stray blank tab, and the
              // agent keeps working on the page it had.
              await opened.close().catch(() => undefined);
              active = previous;
              return failure;
            }
          } else if (operation.action === 'select' || operation.action === 'close') {
            const tab = findTab(operation.tabId);
            if (tab === null) return refused('tab-not-found', `No tab ${operation.tabId}`);
            if (operation.action === 'select') {
              active = tab;
              await tab.bringToFront();
            } else {
              await tab.close();
            }
          }
          const pages = context.pages();
          return ok({
            kind: 'tabs',
            tabs: await Promise.all(pages.map(summarize)),
            activeTabId: active === null ? null : (tabIds.get(active) ?? null),
          });
        }
        case 'login':
          // Only an opened login is typed, through `login` below; a sealed one never reaches the page.
          return refused('credential-unavailable', 'A login must be opened by the worker first.');
        case 'restore':
          // Only an opened saved sign-in is restored, through `restoreSession` below.
          return refused('credential-unavailable', 'A saved sign-in must be opened by the worker first.');
      }
    } catch (error) {
      return refused('operation-failed', errorText(error));
    }
  };

  /** The first visible match in the page's MAIN frame, as a handle bound to the document it is in. */
  const findField = async (page: Page, selectors: readonly string[], within: ElementHandle | null = null): Promise<ElementHandle | null> => {
    for (const selector of selectors) {
      const handle = within === null ? await page.mainFrame().$(selector) : await within.$(selector);
      if (handle !== null) return handle;
    }
    return null;
  };

  const login = async (fill: LoginFill): Promise<BrowserControlResponse> => {
    const page = await activePage();
    // From the first keystroke on, every picture of this browser is masked (and refused while a value shows).
    typedValues.push(...fillKnownValues({ password: fill.password, totpCodes: fill.totp.map((code) => code.code) }));
    // Every document the main frame commits during this login, a back-forward-cache restore included.
    let mainFrameNavigations = 0;
    const countNavigation = (navigated: Frame) => {
      if (navigated === page.mainFrame()) mainFrameNavigations += 1;
    };
    page.on('framenavigated', countNavigation);
    const filled = { username: false, password: false, totp: false };
    // The sites' state before anything is typed, to tell a sign-in from a submitted form (slice 4c).
    const before = await readSiteState({ context, allowedOrigins: fill.allowedOrigins }).catch(() => null);
    const done = async (): Promise<BrowserControlResponse> => {
      const authenticated = await signedInSince({ page, before, allowedOrigins: fill.allowedOrigins });
      return ok({ kind: 'login', page: await summarize(page), filled: { ...filled } satisfies LoginFilled, authenticated });
    };

    /** A CSS attribute value, quoted. */
    const quoted = (value: string) => `"${value.replace(/["\\]/g, (char) => `\\${char}`)}"`;

    /** The form a field submits with: the one its `form` attribute names, or the one it sits in. */
    const formOf = async (field: ElementHandle): Promise<ElementHandle | null> => {
      const formId = await field.getAttribute('form');
      if (formId !== null && formId !== '') return page.mainFrame().$(`form[id=${quoted(formId)}]`);
      return field.$('xpath=ancestor::form[1]');
    };

    /** Every place a form could submit to: its `action`, and each submit control's `formaction` (inside it or tied to it by `form=`). */
    const targetsOf = async (form: ElementHandle | null): Promise<readonly string[]> => {
      if (form === null) return [];
      const action = (await form.getAttribute('action')) ?? '';
      const formId = await form.getAttribute('id');
      const tied = formId === null || formId === '' ? [] : await page.mainFrame().$$(`[form=${quoted(formId)}][formaction]`);
      const controls = [...(await form.$$('[formaction]')), ...tied];
      const formactions = await Promise.all(controls.map((control) => control.getAttribute('formaction')));
      return [action, ...formactions.filter((target): target is string => target !== null)];
    };

    /** May this field be typed into right now? Main frame only; the page's current origin and the field's form targets. */
    const admits = async (field: ElementHandle, step: FillStep): Promise<BrowserControlResponse | null> => {
      if ((await field.ownerFrame()) !== page.mainFrame()) return refused('origin-not-allowed', ORIGIN_DETAIL.page_origin_not_allowed);
      const base = await page.mainFrame().$('base[href]');
      const baseHref = base === null ? null : await base.getAttribute('href');
      const verdict = decideFillOrigin({ pageUrl: page.url(), baseHref, formTargets: await targetsOf(await formOf(field)), approvedOrigin: fill.origin, allowedOrigins: fill.allowedOrigins, step });
      return verdict.fill ? null : refused('origin-not-allowed', ORIGIN_DETAIL[verdict.reason]);
    };

    /**
     * From a step's first keystroke until that step is submitted, the page stays put: every main-frame navigation is
     * cancelled (`aborted`, so Chromium keeps the page rather than showing an error page), so keystrokes cannot follow a
     * page that navigates itself away — even one whose request goes out after the keystrokes. It is released for the
     * submit and while the next step loads, so a site's own redirects after a submit still run. A code field that
     * submits itself on the last digit is cancelled the same way; the explicit submit sends it.
     */
    let held = false;
    const hold = (route: Route) => (route.request().isNavigationRequest() && route.request().frame() === page.mainFrame() ? route.abort('aborted') : route.fallback());
    const holdPage = async () => {
      if (held) return;
      await page.route('**/*', hold);
      held = true;
    };
    const releasePage = async () => {
      if (!held) return;
      held = false;
      await page.unroute('**/*', hold).catch(() => undefined);
    };

    const typeInto = async (field: ElementHandle, value: string, step: FillStep, secret: boolean): Promise<BrowserControlResponse | null> => {
      // The hold goes on BEFORE the check, so no navigation can start between the check and the keystrokes; one already
      // in flight (or a back-forward-cache restore, which sends no request) is caught by the navigation count below.
      await holdPage();
      const refusal = await admits(field, step);
      if (refusal !== null) return refusal;
      const navigationsBefore = mainFrameNavigations;
      await field.fill(value, { timeout: ACTION_TIMEOUT_MS });
      if (mainFrameNavigations !== navigationsBefore) return refused('origin-not-allowed', 'The page changed while the login was being typed, so it was stopped.');
      // A secret must have landed in THIS field, on a page still on the account's sites; anything else stops here.
      const landed = !secret || (await field.inputValue({ timeout: ACTION_TIMEOUT_MS }).then((typed) => typed === value, () => false));
      const still = await admits(field, step);
      if (still !== null) return still;
      return landed ? null : refused('origin-not-allowed', 'The page changed while the login was being typed, so it was stopped.');
    };

    const submit = async (field: ElementHandle): Promise<BrowserControlResponse | null> => {
      const refusal = await admits(field, 'later');
      if (refusal !== null) return refusal;
      await releasePage();
      await field.press('Enter', { timeout: ACTION_TIMEOUT_MS });
      await page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
      return null;
    };

    const waitForField = async (selector: string): Promise<ElementHandle | null> => {
      await page.mainFrame().locator(selector).first().waitFor({ state: 'visible', timeout: LOGIN_STEP_TIMEOUT_MS }).catch(() => undefined);
      return page.mainFrame().$(selector);
    };

    try {
      let password = await findField(page, [PASSWORD_SELECTOR]);
      // A page asking only for an authenticator code (a retry after an expired code): the code step alone.
      const codeOnly = password === null && fill.totp.length > 0 ? await findField(page, [TOTP_SELECTOR]) : null;
      if (codeOnly !== null) {
        const code = codeAt({ codes: fill.totp, now: fill.clock() });
        if (code === null) return refused('credential-unavailable', CODE_EXPIRED_DETAIL);
        const entered = (await typeInto(codeOnly, code, 'first', true)) ?? (await submit(codeOnly));
        if (entered !== null) return entered;
        filled.totp = true;
        return await done();
      }
      if (password === null) {
        // A two-step sign-in: the username first, then the password on the next page.
        const username = await findField(page, USERNAME_SELECTORS);
        if (username === null) return refused('login-form-not-found', 'No sign-in form is on this page.');
        const typed = (await typeInto(username, fill.username, 'first', false)) ?? (await submit(username));
        if (typed !== null) return typed;
        filled.username = true;
        password = await waitForField(PASSWORD_SELECTOR);
        if (password === null) return refused('login-form-not-found', 'The site did not ask for a password after the username.');
      } else {
        const form = await password.$('xpath=ancestor::form[1]');
        const username = (form === null ? null : await findField(page, USERNAME_SELECTORS, form)) ?? (await findField(page, USERNAME_SELECTORS));
        if (username !== null) {
          const typed = await typeInto(username, fill.username, 'first', false);
          if (typed !== null) return typed;
          filled.username = true;
        }
      }
      // The password's own first check is the approved origin unless a username step already moved on.
      const typed = (await typeInto(password, fill.password, filled.username ? 'later' : 'first', true)) ?? (await submit(password));
      if (typed !== null) return typed;
      filled.password = true;

      if (fill.totp.length > 0) {
        const codeField = await waitForField(TOTP_SELECTOR);
        const code = codeAt({ codes: fill.totp, now: fill.clock() });
        // A code step with no code valid right now is said plainly, never skipped as if there were none.
        if (codeField !== null && code === null) return refused('credential-unavailable', CODE_EXPIRED_DETAIL);
        if (codeField !== null && code !== null) {
          const entered = (await typeInto(codeField, code, 'later', true)) ?? (await submit(codeField));
          if (entered !== null) return entered;
          filled.totp = true;
        }
      }
      return await done();
    } catch {
      // Never the error's text: Playwright's messages quote the call, and the call carries the value typed.
      return refused('operation-failed', 'The login did not complete; the page may have changed.');
    } finally {
      page.off('framenavigated', countNavigation);
      await releasePage();
    }
  };

  /** Does the page (its main frame) ask for a password or a code — a sign-in or a challenge, not a signed-in page? */
  const asksToSignIn = async (page: Page): Promise<boolean> => {
    for (const selector of [PASSWORD_SELECTOR, TOTP_SELECTOR]) {
      if ((await page.mainFrame().$(selector).catch(() => null)) !== null) return true;
    }
    return false;
  };

  /**
   * Positive evidence of a sign-in, never "the form went away": once the page settles, the site must have set or changed
   * a cookie or a stored value on its sites since `before`, AND the page must ask for no password or code (an emailed
   * code, a second password, a CAPTCHA'd retry are all challenges). Site-agnostic, so a heuristic: ADR 0005 §10h.
   */
  const signedInSince = async ({ page, before, allowedOrigins }: { readonly page: Page; readonly before: BrowserStorageState | null; readonly allowedOrigins: readonly string[] }): Promise<boolean> => {
    if (before === null) return false;
    await page.waitForLoadState('load', { timeout: SIGN_IN_SETTLE_MS }).catch(() => undefined);
    const after = await readSiteState({ context, allowedOrigins }).catch(() => null);
    if (after === null || (await asksToSignIn(page))) return false;
    // The site's new tokens are masked from pictures from now on, as a typed password is.
    typedValues.push(...sessionKnownValues(after));
    return siteStateChanged({ before, after });
  };

  const restoreSession = async (restore: SessionRestore): Promise<BrowserControlResponse> => {
    // Its tokens are masked from every picture, and refused while one shows as text, from now on.
    typedValues.push(...sessionKnownValues(restore.state));
    try {
      await writeSiteState({ context, page: await activePage(), state: restore.state, allowedOrigins: restore.allowedOrigins });
    } catch {
      // Never the error's text: it may quote what was being set.
      return refused('operation-failed', 'The saved sign-in could not be restored.');
    }
    const page = await activePage();
    const failure = await navigate(page, restore.origin);
    if (failure !== null) return failure;
    // The site asks to sign in again: it no longer accepts this session (expired, revoked, bound to a device).
    if (await asksToSignIn(page)) return refused('signed-out', 'The site did not accept the saved sign-in and asked to sign in again.');
    return ok({ kind: 'restore', page: await summarize(page) });
  };

  const captureSiteState = async (allowedOrigins: readonly string[]): Promise<BrowserStorageState | null> => {
    try {
      const state = await readSiteState({ context, allowedOrigins });
      typedValues.push(...sessionKnownValues(state));
      return state;
    } catch {
      return null;
    }
  };

  const frame = async (): Promise<BrowserFrame> => {
    const page = await activePage();
    // The live pane is masked the same way; while a filled value shows as text it gets no picture at all.
    if (await showsTypedValue(page)) throw new Error('a filled value is shown on the page');
    const shot = await screenshot(page);
    if (await showsTypedValue(page)) throw new Error('a filled value is shown on the page');
    return { image: shot.image, page: await summarize(page) };
  };

  const humanInput = async (input: HumanInput): Promise<void> => {
    const page = await activePage();
    switch (input.kind) {
      case 'click':
        await page.mouse.click(input.x, input.y);
        return;
      case 'text':
        await page.keyboard.type(input.text);
        return;
      case 'key':
        await page.keyboard.press(input.key);
        return;
    }
  };

  const close = async (): Promise<void> => {
    await context.close().catch(() => undefined);
    await removeProfile(profileDir);
  };

  return { run, login, restoreSession, captureSiteState, frame, humanInput, close };
};
