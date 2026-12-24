import { type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createId } from '@paralleldrive/cuid2';
import type { SeededUser } from '../support/db';
import { sessionPost } from '../support/http';
import { authedContext, gotoChatPage } from './chat.fixture';

/**
 * # Dispatch + multiplayer harness (Phase 0 of the Agent-Session Single Source of Truth epic)
 *
 * The epic's canonical bug: a server-side agent dispatch (`send_session`/`spawn_session` in
 * `apps/web/src/lib/ai/tools/session-tools-runtime.ts` → `dispatchThroughChatPipeline`) POSTs
 * an internal turn through the standard chat routes. The turn persists — the DB gets the user
 * message and the assistant reply — but an OPEN pane showing that conversation stays blank:
 * nothing broadcasts on message persistence, `chat:user_message` is gated on `isShared`
 * (private by default, so your own dispatch is invisible to your own panes), and every client
 * cache handler early-returns unless it already loaded the conversation. Phase 2 (PR 3 of the
 * epic plan) fixes delivery; this harness is the executable spec Phase 2 must turn green.
 *
 * ## What lives here
 *
 * - {@link dispatchMessage} — the "second actor": a server-side message injection that enters
 *   through the FRONT DOOR (session cookie + the session-bound CSRF token from `seedUser()`),
 *   with the same body shape and the same synthetic `X-Browser-Session-Id` a dispatch carries.
 *
 *   It no longer "mirrors `dispatchThroughChatPipeline`'s POST exactly", and that claim was
 *   left here rather than deleted because it USED to be true and its passing is the thing a
 *   reader might otherwise assume. The runtime now signs a payload and POSTs
 *   `/api/internal/agent-dispatch`; it does not forward credentials or mint a CSRF token, and
 *   it does not touch the public chat URL at all. What this fixture still exercises is what it
 *   was always FOR: the persistence and broadcast path a dispatched turn lands on, which both
 *   entry points share downstream of auth. The signing hop itself is unit-tested in
 *   `session-tools-dispatch.test.ts` and `api/internal/agent-dispatch/__tests__/route.test.ts`.
 * - {@link openChatWindow} — a conversation in its own browser context. Two of them for one user
 *   are two windows: each context mints its own `X-Browser-Session-Id`, so the app treats them as
 *   separate tabs.
 */

export interface DispatchOptions {
  /**
   * Target a page-anchored conversation on this AI_CHAT page — the request then carries
   * `chatId`, exactly as `dispatchThroughChatPipeline` does for a worker with an agent page.
   * Omit to target a global-assistant conversation, which carries no `chatId` and is resolved
   * from `conversationId`.
   */
  agentPageId?: string;
  /**
   * Which public URL to send through. `pipeline` (the default) is what the runtime now does
   * for EVERY worker since the chat route consolidation (epic "Agent-Session Single Source of
   * Truth", Phase 5): one internal path, and the pipeline picks the page-agent or
   * global-assistant strategy from the conversation.
   *
   * `legacy-global` is the pre-consolidation URL for a global worker. It is kept — and
   * exercised — because that URL is still public and still supported: deployed browsers, the
   * desktop app, mobile and the CLI all address it by name, so a spec proving both surfaces
   * land on the same transcript is the compat evidence.
   */
  surface?: 'pipeline' | 'legacy-global';
}

/**
 * Server-side message injection: POST one user turn into `conversationId` through the same
 * chat route an agent dispatch uses, as `user`. Resolves once the whole assistant stream has
 * been consumed (Playwright's request API buffers the full body), i.e. the model turn is over
 * — though the terminal DB write happens in the route's `onFinish` and can commit a beat
 * later, so specs asserting on persistence should poll.
 *
 * Auth surprises, documented so nobody re-derives them:
 * - Both routes REQUIRE `X-Browser-Session-Id` (400 without it). The runtime sends a
 *   synthetic `agent-dispatch-<id>`; we mirror that.
 * - CSRF: the runtime mints a token internally from the forwarded session; the front-door
 *   equivalent is `seedUser()`'s `csrf`, which `sessionPost` already sends. No Origin header
 *   is needed — `validateOrigin` allows a missing Origin.
 * - `x-agent-dispatch-depth` is deliberately NOT sent: depth only feeds the A→B→C chain cap,
 *   and the routes persist/broadcast identically either way.
 */
export async function dispatchMessage(
  request: APIRequestContext,
  user: SeededUser,
  conversationId: string,
  text: string,
  opts: DispatchOptions = {},
): Promise<void> {
  const url =
    opts.surface === 'legacy-global'
      ? `/api/ai/global/${encodeURIComponent(conversationId)}/messages`
      : '/api/ai/chat';
  const body = {
    ...(opts.agentPageId !== undefined ? { chatId: opts.agentPageId } : {}),
    conversationId,
    messages: [{ id: createId(), role: 'user', parts: [{ type: 'text', text }] }],
  };
  const res = await sessionPost(request, url, user, body, {
    'x-browser-session-id': `agent-dispatch-${createId()}`,
  });
  if (!res.ok()) {
    throw new Error(
      `dispatchMessage: ${url} answered ${res.status()}: ${(await res.text()).slice(0, 500)}`,
    );
  }
  // ok() implies the stream body was fully buffered — the assistant turn has completed.
}

/** One signed-in window with an agent's conversation open in it. */
export interface ChatWindow {
  context: BrowserContext;
  page: Page;
  chat: Locator;
}

/** Opens a conversation of an agent page in a browser of its own. The caller closes `context`. */
export async function openChatWindow(
  browser: Browser,
  user: SeededUser,
  baseURL: string,
  pageId: string,
  conversationId: string,
): Promise<ChatWindow> {
  const context = await authedContext(browser, user.sessionToken, baseURL);
  const page = await context.newPage();
  return { context, page, chat: await gotoChatPage(page, user.driveId, pageId, conversationId) };
}
