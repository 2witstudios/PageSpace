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
 *  - A website login (`login`, slice 4) is found by the driver's OWN fixed
 *    selectors in the MAIN frame only (a login form inside an iframe is
 *    another document, possibly another site's) and typed through element
 *    HANDLES: a handle belongs to one document, so if the page navigates
 *    between the origin check and the keystrokes, the fill fails instead of
 *    landing in the next page's field. Before every field and before
 *    submitting, `decideFillOrigin` is asked about the page's CURRENT
 *    top-level URL and the field's form target.
 */
import { rm } from 'node:fs/promises';
import { chromium, type BrowserContext, type ElementHandle, type Page } from 'playwright-core';
import type { BrowserControlResponse, BrowserOperation, BrowserOperationResult, LoginFilled, PageSummary } from './browser-operation.ts';
import { decideFillOrigin, type FillOriginRefusal, type FillStep } from '@pagespace/lib/agent-accounts/password/decide-fill-origin';
import { codeAt, type TotpCode } from '@pagespace/lib/agent-accounts/password/totp';
import type { HumanInput } from './control-instruction.ts';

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

export type BrowserDriver = {
  readonly run: (operation: BrowserOperation) => Promise<BrowserControlResponse>;
  readonly login: (fill: LoginFill) => Promise<BrowserControlResponse>;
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
  'input[type="text"]:visible',
  'input:not([type]):visible',
];
const TOTP_SELECTOR = [
  'input[autocomplete="one-time-code"]',
  ...['name*="otp" i', 'id*="otp" i', 'name*="totp" i', 'name*="2fa" i', 'name*="mfa" i', 'name*="code" i'].map((attribute) => `input[${attribute}]${NOT_A_SECRET_FIELD}`),
  'input[inputmode="numeric"]',
]
  .map((selector) => `${selector}:visible`)
  .join(', ');

const ORIGIN_DETAIL: Readonly<Record<FillOriginRefusal, string>> = {
  page_origin_not_allowed: 'The page is not on one of this login’s sites (it may have redirected elsewhere), so nothing more was typed.',
  page_origin_not_approved: 'The page is not on the site this login was approved for, so nothing was typed.',
  form_target_not_allowed: 'The login form would send the password to a site this login is not for, so nothing more was typed.',
};

const refused = (reason: 'element-not-found' | 'tab-not-found' | 'navigation-denied' | 'operation-failed' | 'origin-not-allowed' | 'login-form-not-found' | 'credential-unavailable', detail: string): BrowserControlResponse => ({
  ok: false,
  refusal: { reason, detail },
});

const errorText = (error: unknown): string => (error instanceof Error ? error.message.split('\n')[0] : String(error));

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

  const screenshot = async (page: Page): Promise<{ readonly mediaType: 'image/jpeg'; readonly base64: string }> => ({
    mediaType: 'image/jpeg',
    base64: (await page.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY })).toString('base64'),
  });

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
        case 'screenshot':
          return ok({ kind: 'screenshot', page: await summarize(page), image: await screenshot(page) });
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
    const filled = { username: false, password: false, totp: false };
    const done = async (): Promise<BrowserControlResponse> => ok({ kind: 'login', page: await summarize(page), filled: { ...filled } satisfies LoginFilled });

    /** May this field be typed into right now? Main frame only; the page's current origin and the field's form target. */
    const admits = async (field: ElementHandle, step: FillStep): Promise<BrowserControlResponse | null> => {
      if ((await field.ownerFrame()) !== page.mainFrame()) return refused('origin-not-allowed', ORIGIN_DETAIL.page_origin_not_allowed);
      const form = await field.$('xpath=ancestor::form[1]');
      const formAction = form === null ? null : await form.getAttribute('action');
      const verdict = decideFillOrigin({ pageUrl: page.url(), formAction, approvedOrigin: fill.origin, allowedOrigins: fill.allowedOrigins, step });
      return verdict.fill ? null : refused('origin-not-allowed', ORIGIN_DETAIL[verdict.reason]);
    };

    const typeInto = async (field: ElementHandle, value: string, step: FillStep): Promise<BrowserControlResponse | null> => {
      const refusal = await admits(field, step);
      if (refusal !== null) return refusal;
      await field.fill(value, { timeout: ACTION_TIMEOUT_MS });
      return null;
    };

    const submit = async (field: ElementHandle): Promise<BrowserControlResponse | null> => {
      const refusal = await admits(field, 'later');
      if (refusal !== null) return refusal;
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
      if (password === null) {
        // A two-step sign-in: the username first, then the password on the next page.
        const username = await findField(page, USERNAME_SELECTORS);
        if (username === null) return refused('login-form-not-found', 'No sign-in form is on this page.');
        const typed = (await typeInto(username, fill.username, 'first')) ?? (await submit(username));
        if (typed !== null) return typed;
        filled.username = true;
        password = await waitForField(PASSWORD_SELECTOR);
        if (password === null) return refused('login-form-not-found', 'The site did not ask for a password after the username.');
      } else {
        const form = await password.$('xpath=ancestor::form[1]');
        const username = (form === null ? null : await findField(page, USERNAME_SELECTORS, form)) ?? (await findField(page, USERNAME_SELECTORS));
        if (username !== null) {
          const typed = await typeInto(username, fill.username, 'first');
          if (typed !== null) return typed;
          filled.username = true;
        }
      }
      // The password's own first check is the approved origin unless a username step already moved on.
      const typed = (await typeInto(password, fill.password, filled.username ? 'later' : 'first')) ?? (await submit(password));
      if (typed !== null) return typed;
      filled.password = true;

      if (fill.totp.length > 0) {
        const codeField = await waitForField(TOTP_SELECTOR);
        const code = codeAt({ codes: fill.totp, now: fill.clock() });
        if (codeField !== null && code !== null) {
          const entered = (await typeInto(codeField, code, 'later')) ?? (await submit(codeField));
          if (entered !== null) return entered;
          filled.totp = true;
        }
      }
      return await done();
    } catch (error) {
      return refused('operation-failed', errorText(error));
    }
  };

  const frame = async (): Promise<BrowserFrame> => {
    const page = await activePage();
    return { image: await screenshot(page), page: await summarize(page) };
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
    await rm(profileDir, { recursive: true, force: true });
  };

  return { run, login, frame, humanInput, close };
};
