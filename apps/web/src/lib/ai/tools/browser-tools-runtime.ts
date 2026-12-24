/**
 * Production wiring for the browser tools — the composition root, and the
 * one place in the web app that chooses a substrate.
 *
 * Nothing is exposed unless an operator configures BOTH:
 *  - `BROWSER_SUBSTRATE` — `local` (a worker process per session on this
 *    host; development and onprem) or `sprites` (an agent's own Sprites, D-19),
 *    and
 *  - `BROWSER_WORKER_SIGNING_KEY` — a base64 PKCS#8 Ed25519 private key. Its
 *    public half is pinned into every worker at provision; the private half
 *    never leaves this process. Unset or unusable ⇒ no browser tools, never
 *    an ephemeral key (the env-bridge rule).
 *
 * `local` additionally needs `BROWSER_WORKER_EXECUTABLE`, the path of a
 * Chromium build that exists on this host: the web image ships no browser
 * (playwright-core is only the driver), so without one every session would
 * fail at launch — the tools stay hidden instead. The same holds for the
 * worker entry: `BROWSER_WORKER_ENTRY`, or else the compiled worker beside the
 * browser-worker dist, which a production build loads but `next dev` (which
 * compiles the package from source) does not have.
 *
 * `sprites` additionally needs `SPRITES_API_TOKEN` (held by the adapter,
 * used only to reach the worker's port and to set up the agent's Sprites)
 * and the worker bundle `build:sprite-bundle` produces — `worker.mjs` and
 * `worker.json` in `BROWSER_WORKER_SPRITE_BUNDLE_DIR` (the web image puts
 * them in `/app/browser-worker-sprite`). Each agent keeps its own Sprites with
 * the browser installed once; every session gets a fresh worker and profile.
 */
import type { Tool } from 'ai';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrivateKey, createPublicKey, sign as nodeSign, type KeyObject } from 'node:crypto';
import { SpritesClient } from '@fly/sprites';
import { createLocalChromiumSubstrate, defaultWorkerEntry } from '@pagespace/browser-worker/local-chromium-substrate-adapter';
import { createSpritesBrowserSubstrate, type SpriteWorkerBundle } from '@pagespace/browser-worker/sprites-substrate-adapter';
import { createSpriteShell, createSpritesHost } from './browser-sprites-host';
import { createBrowserSessionClient, type BrowserSessionClient } from '@pagespace/browser-worker/browser-session-client';
import type { BrowserSubstrate } from '@pagespace/browser-worker/browser-substrate';
import { createBrowserTools, type LoginBrowser, type OperateBrowser } from './browser-tools';
import { toBrowserLoginToolResult } from '@pagespace/lib/agent-accounts/password/to-browser-login-tool-result';
import { runBrowserLogin } from './browser-login-flow';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { toolActor } from './actor-permissions';
import { callerOf } from './http-request-tools';
import type { ConversationId } from '@pagespace/lib/agent-accounts/grant';
import { createBrowserMeter, type BrowserBilling } from './browser-metering-adapter';
import { browserSessionFor } from './browser-session-for';
import { registerLiveBrowserSignOut } from '@/lib/agent-accounts/live-browser-sign-out';
import { isFreeHomeComputeEnabled } from '@pagespace/lib/billing/sandbox-eligibility';
import type { SandboxGate } from './sandbox-tools';
import { productionSandboxGate, resolveSandboxActorContext } from './sandbox-tools-runtime';

const IDLE_SWEEP_INTERVAL_MS = 60_000;

type ControlKey = { readonly publicKey: string; readonly sign: (message: Uint8Array) => Uint8Array };

const loadControlKey = (raw: string | undefined): ControlKey | null => {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return null;
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    return null;
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') return null;
  return {
    publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64'),
    sign: (message) => new Uint8Array(nodeSign(null, message, privateKey)),
  };
};

const DEFAULT_SPRITE_BUNDLE_DIR = '/app/browser-worker-sprite';
const REAP_INTERVAL_MS = 10 * 60 * 1000;

/** The worker bundle and its manifest, or `null` when they are not where configured. */
const loadSpriteWorkerBundle = (dir: string): SpriteWorkerBundle | null => {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'worker.json'), 'utf8')) as { version?: unknown; playwrightVersion?: unknown };
    if (typeof manifest.version !== 'string' || typeof manifest.playwrightVersion !== 'string') return null;
    return { code: new Uint8Array(readFileSync(join(dir, 'worker.mjs'))), version: manifest.version, playwrightVersion: manifest.playwrightVersion };
  } catch {
    return null;
  }
};

const buildSpritesSubstrate = (): BrowserSubstrate | null => {
  const token = process.env.SPRITES_API_TOKEN?.trim();
  const bundle = loadSpriteWorkerBundle(process.env.BROWSER_WORKER_SPRITE_BUNDLE_DIR?.trim() || DEFAULT_SPRITE_BUNDLE_DIR);
  if (!token || bundle === null) return null;
  const client = new SpritesClient(token);
  return createSpritesBrowserSubstrate({ host: createSpritesHost(client), shell: createSpriteShell(client), bundle, token });
};

const buildSubstrate = (): BrowserSubstrate | null => {
  switch (process.env.BROWSER_SUBSTRATE?.trim()) {
    case 'local': {
      const executablePath = process.env.BROWSER_WORKER_EXECUTABLE?.trim();
      if (!executablePath || !existsSync(executablePath)) return null;
      const entryPath = process.env.BROWSER_WORKER_ENTRY?.trim() || defaultWorkerEntry();
      if (!existsSync(entryPath)) return null;
      return createLocalChromiumSubstrate({ entryPath, executablePath });
    }
    case 'sprites':
      return buildSpritesSubstrate();
    default:
      return null;
  }
};

let cached: { readonly client: BrowserSessionClient<BrowserBilling> } | null | undefined;

/** The session client, or `null` when no substrate/key is configured. Built once per process. */
function browserSessionClient(): BrowserSessionClient<BrowserBilling> | null {
  if (cached !== undefined) return cached?.client ?? null;
  const key = loadControlKey(process.env.BROWSER_WORKER_SIGNING_KEY);
  const substrate = key === null ? null : buildSubstrate();
  if (key === null || substrate === null) {
    cached = null;
    return null;
  }
  // A browser is one person's (its billing actor): a person's sign-out reaches only their browsers.
  const client = createBrowserSessionClient<BrowserBilling>({ substrate, controlPublicKey: key.publicKey, sign: key.sign, meter: createBrowserMeter(), personOf: (billing) => billing.actorId });
  registerLiveBrowserSignOut(async (input) => {
    await client.signOut(input);
  });
  setInterval(() => void client.sweepIdle().catch(() => undefined), IDLE_SWEEP_INTERVAL_MS).unref();
  // Machines outlive this process: empty the ones whose sessions no web process will end (a
  // restart or deploy forgets its sessions, and a paused Sprite's worker cannot time itself out).
  const reap = substrate.reap;
  if (reap !== undefined) setInterval(() => void reap().catch(() => undefined), REAP_INTERVAL_MS).unref();
  cached = { client };
  return client;
}

export function isBrowserSubstrateConfigured(): boolean {
  return browserSessionClient() !== null;
}

const operate: OperateBrowser = async ({ ctx, operation }) => {
  const client = browserSessionClient();
  if (client === null) return { ok: false, refusal: { reason: 'unavailable', detail: 'The browser is not configured on this server.' } };
  const { sessionId, machineId, agentId, billing } = browserSessionFor(ctx);
  return client.operate({ session: { sessionId, machineId, allowedOrigins: null, billing }, agentId, operation });
};

/**
 * A website login (slice 4): the authority decides and gets the approval; the browser hands out a one-time
 * key; the plane seals the login to it; this process relays the sealed blob in a `login` operation it cannot
 * read, and hands the model only what the browser reports (the page, which fields it filled).
 */
const login: LoginBrowser = async ({ ctx, context, accountId, origin, usePassword }) => {
  const client = browserSessionClient();
  const authority = getAccountAuthority();
  if (client === null || authority === null) return toBrowserLoginToolResult({ accountId, authority: { ok: false, reason: 'browser_unavailable' }, browser: null });
  const { sessionId, machineId, agentId, billing } = browserSessionFor(ctx);
  return runBrowserLogin({
    client,
    authority,
    session: { sessionId, machineId, allowedOrigins: null, billing },
    agentId,
    actor: toolActor(context),
    // The login is bound to the browser session's own conversation (never callerOf's per-turn fallback), so the
    // approval a person gives is redeemed by the retry in that same conversation and browser.
    caller: { ...callerOf(context), conversationId: ctx.conversationId as ConversationId },
    accountId,
    origin,
    usePassword,
  });
};

/**
 * The sandbox gate, asked as if the run were outside Home: the browser is its own
 * billable machine, so the one env a Free plan includes does not cover it.
 */
export const productionBrowserGate: SandboxGate = async (ctx, actor) => {
  const decision = await productionSandboxGate({ ...ctx, homeEnvId: undefined }, actor);
  return isFreeHomeComputeEnabled() && !decision.ok && decision.reason === 'tier_ineligible'
    ? { ...decision, error: 'The browser requires a Pro plan or above.' }
    : decision;
};

/**
 * Production browser tools, or none. Registered next to the sandbox tools
 * behind the CODE_EXECUTION kill switch, and only when a substrate and key
 * are configured — an unconfigured server shows the model no browser at all.
 */
export function buildBrowserTools(): Record<string, Tool> {
  if (!isBrowserSubstrateConfigured()) return {};
  return createBrowserTools({ resolveContext: resolveSandboxActorContext, gate: productionBrowserGate, operate, login });
}
