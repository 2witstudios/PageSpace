import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
// Public package export, not a reach into packages/lib/src: `@pagespace/lib` exposes
// `./consent`, and it resolves to the same built module the app under test consumes.
import {
  CONSENT_COOKIE_NAME,
  defaultConsentState,
  rejectNonEssential,
  serializeConsentState,
} from '@pagespace/lib/consent';
import { hydrated, imagoPath } from './imago.fixture';

/**
 * Chat UI fixtures (7.0c).
 *
 * The shared `storageState.json` user from global-setup is NOT usable for chat specs: it is
 * created with the factory default `currentAiProvider: 'openai'`, so its AI calls never
 * reach the mock OpenRouter. Chat specs seed their OWN user via `seedUser()` (which defaults
 * to openrouter) and turn that user's session token into a logged-in browser context with
 * `authedContext` below — the same opt-out-of-storageState pattern the metering specs use,
 * which also keeps specs order-independent under `workers: 1`.
 */

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A logged-in browser context for a `seedUser()` session token.
 *
 * `baseURL` must be passed through to `newContext`: a manually-created context does NOT
 * inherit the project's `use.baseURL`, so without it every relative `page.goto`
 * in `gotoChatPage` fails on an invalid URL before the chat UI is ever reached. Same reason
 * `07-file-uploads.spec.ts:99` passes it.
 *
 * The cookie mirrors the exact shape global-setup writes into storageState (name `session`,
 * httpOnly, sameSite Strict, domain from baseURL, secure only on https) — that shape IS the
 * contract; drift here shows up as an unexplained redirect to /signin.
 *
 * Opening TWO contexts on the same token is expected and safe (7.4 does exactly that): the
 * per-tab identity the app dedups on is the client-generated `X-Browser-Session-Id`, which
 * each context generates independently.
 *
 * `options` is merged into `newContext` for the rare spec that needs a context-level
 * capability the cookie shape has nothing to do with — today only
 * `18-sidebar-directory-live.spec.ts`'s `serviceWorkers: 'block'`, which guards its
 * request interception: Playwright cannot see a fetch that goes through a service worker. The
 * app registers none today. Keep it for capabilities, not for auth: `baseURL` and the cookies
 * below are the contract this helper exists to own, and are applied after the spread so a
 * caller cannot accidentally break them.
 */
export async function authedContext(
  browser: Browser,
  sessionToken: string,
  baseURL: string,
  options: Parameters<Browser['newContext']>[0] = {},
): Promise<BrowserContext> {
  const url = new URL(baseURL);
  const context = await browser.newContext({ ...options, baseURL });
  await context.addCookies([
    {
      name: 'session',
      value: sessionToken,
      domain: url.hostname,
      path: '/',
      httpOnly: true,
      secure: url.protocol === 'https:',
      sameSite: 'Strict',
      expires: Math.floor((Date.now() + SESSION_TTL_MS) / 1000),
    },
    consentCookie(url),
  ]);
  return context;
}

/**
 * Pre-record a cookie-consent decision so the banner never renders.
 *
 * This is REQUIRED for any spec that clicks the composer, not a cosmetic nicety: the banner
 * is `fixed inset-x-0 bottom-0 z-[100]` (CookieBanner.tsx) and therefore sits directly on top
 * of the chat input. Playwright refuses to click an element another node will receive the
 * pointer event for, so `chat-send` never becomes actionable and the click waits out the
 * entire test timeout — surfacing as an inscrutable hung click rather than "a banner is in
 * the way".
 *
 * The decision is BUILT by the app's own `rejectNonEssential` and serialized by its own
 * `serializeConsentState`, rather than hand-rolling the state literal. That is deliberate: it
 * makes "only necessary is granted, exactly as a rejecting user gets" and "the shape matches
 * what the app writes" properties the code enforces, instead of claims a comment asserts and
 * a schema change silently breaks. `serializeConsentState` also stamps `CONSENT_VERSION` and
 * normalizes the categories, so this cookie cannot drift from the parser's gate.
 *
 * The single `encodeURIComponent` mirrors `buildConsentCookieString` (`cookie-utils.ts:39`);
 * `readCookieValue` decodes exactly once, so double-encoding here would fail the parse.
 *
 * What this does NOT buy: if a version bump changes what the categories MEAN, it flows
 * silently through and the banner stays suppressed. Re-check by hand when the semantics move.
 */
export function consentCookie(url: URL): Parameters<BrowserContext['addCookies']>[0][number] {
  const decided = rejectNonEssential(defaultConsentState(), new Date(0).toISOString());
  return {
    name: CONSENT_COOKIE_NAME,
    value: encodeURIComponent(serializeConsentState(decided)),
    domain: url.hostname,
    path: '/',
    httpOnly: false,
    secure: url.protocol === 'https:',
    sameSite: 'Lax',
  };
}

/**
 * An agent page's address. The page starts a new conversation by itself; `conversationId` opens an
 * existing one, which the page takes from the address once, so a reload is back to a new one.
 */
export const agentPagePath = (driveId: string, pageId: string, conversationId?: string): string =>
  `${imagoPath(driveId, `files/${pageId}`)}${conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''}`;

/**
 * Open an agent's page and return its chat: the middle of the window, never Imago's own chat in the
 * column beside it, which has a composer and messages of its own.
 */
export async function gotoChatPage(page: Page, driveId: string, pageId: string, conversationId?: string): Promise<Locator> {
  await page.goto(agentPagePath(driveId, pageId, conversationId));
  await hydrated(page);
  const chat = page.locator('[data-slot="object"]');
  // Shown, not editable: someone who can only view the agent gets a composer they can't type in.
  await expect(chat.getByTestId('chat-textarea')).toBeVisible({ timeout: 30_000 });
  return chat;
}

/** The replies in a chat: the role is on the message element itself. */
export const repliesIn = (chat: Locator): Locator => chat.locator('[data-testid="chat-message"][data-role="assistant"]');

/**
 * Type into a chat's composer and send. `scope` is one chat (what `gotoChatPage` returns, a pane, or
 * Imago's column), never the page: two chats can be on screen, each with its own composer.
 *
 * The fill is retried until Send turns on: Send also waits to know who pays for the message.
 */
export async function sendChatMessage(scope: Locator, text: string): Promise<void> {
  const textarea = scope.getByTestId('chat-textarea');
  const send = scope.getByTestId('chat-send');

  await expect(async () => {
    await textarea.fill(text);
    await expect(send).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });

  await send.click();
}
