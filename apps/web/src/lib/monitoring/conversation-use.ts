/**
 * Daily counts for the assistant conversation routes, and for new assistant conversations.
 *
 * Each call writes one `system_logs` row (ClickHouse when that is on) in the category `conversation_use`. It holds the
 * route or the place that made the conversation, how the caller signed in, the kind of client and the result. It never
 * holds who called, which conversation, or anything they wrote, so nothing here may take an id or text.
 *
 * It writes past the logger on purpose: LOG_LEVEL and LOG_DESTINATION may drop info lines, and a dropped line would read
 * as "nobody called".
 *
 * To read the counts: `bun scripts/conversation-use.ts --days 7`.
 */

import { CONVERSATION_USE_CATEGORY } from '@pagespace/lib/logging/conversation-use';
import { writeLogsToDatabase } from '@pagespace/lib/logging/logger-database';
import { isElectronShell } from '@/lib/auth/native-shell';
import { MCP_TOKEN_PREFIX, OAUTH_ACCESS_TOKEN_PREFIX, SESSION_TOKEN_PREFIX } from '@/lib/auth/token-prefixes';

export type CountedRoute =
  | '/api/ai/global'
  | '/api/ai/global/active'
  | '/api/ai/global/location'
  | '/api/ai/global/[id]'
  | '/api/ai/global/[id]/usage'
  | '/api/ai/global/[id]/messages'
  | '/api/ai/global/[id]/messages/[messageId]';

/** The places that make a new assistant conversation. */
export type CreationPoint =
  | 'conversation-route'
  | 'first-message'
  | 'workspace'
  | 'new-workspace'
  | 'agent-tool'
  | 'wallet-choice'
  | 'voice';

/** `agent` and `service`: no person's request; an agent's tool, or a signed call from another PageSpace service. */
export type SignInKind = 'session-cookie' | 'session-token' | 'account-key' | 'oauth' | 'agent' | 'service' | 'other' | 'none';

/** `mobile-app` includes any page opened in an app's built-in browser, which looks the same from here. */
export type ClientKind = 'browser' | 'desktop-app' | 'mobile-app' | 'script' | 'agent' | 'service' | 'none';

export interface Caller {
  readonly signIn: SignInKind;
  readonly client: ClientKind;
}

export const AGENT_CALLER: Caller = { signIn: 'agent', client: 'agent' };
export const SERVICE_CALLER: Caller = { signIn: 'service', client: 'service' };

/** The credential the request presents, valid or not: a refused call counts as what it tried. */
export function signInKindOf(headers: Headers): SignInKind {
  const authorization = headers.get('authorization');
  if (authorization?.startsWith('Bearer ')) {
    const token = authorization.slice('Bearer '.length);
    if (token.startsWith(MCP_TOKEN_PREFIX)) return 'account-key';
    if (token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) return 'oauth';
    if (token.startsWith(SESSION_TOKEN_PREFIX)) return 'session-token';
    return 'other';
  }
  return /(?:^|;\s*)session=/.test(headers.get('cookie') ?? '') ? 'session-cookie' : 'none';
}

export function clientKindOf(headers: Headers): ClientKind {
  const userAgent = headers.get('user-agent') ?? '';
  if (userAgent === '') return 'none';
  if (isElectronShell(userAgent)) return 'desktop-app';
  if (!userAgent.startsWith('Mozilla/')) return 'script';
  // iOS's web view leaves out the `Safari/` every browser there sends; Android's says `; wv)`.
  const isIosWebView = /\b(iPhone|iPad|iPod)\b/.test(userAgent) && !userAgent.includes('Safari/');
  return isIosWebView || userAgent.includes('; wv)') ? 'mobile-app' : 'browser';
}

export const callerOf = (request: Request): Caller => ({
  signIn: signInKindOf(request.headers),
  client: clientKindOf(request.headers),
});

type Counted =
  | { readonly kind: 'route'; readonly at: CountedRoute; readonly method: string; readonly result: string }
  | { readonly kind: 'created'; readonly at: CreationPoint; readonly result: 'created' | 'failed' };

function count(counted: Counted, { signIn, client }: Caller): void {
  // Never awaited and never thrown: a lost count must not slow or break a chat.
  void writeLogsToDatabase([
    {
      timestamp: new Date().toISOString(),
      level: 'info',
      message: `conversation ${counted.kind}`,
      context: {
        category: CONVERSATION_USE_CATEGORY,
        ...(counted.kind === 'route' && { method: counted.method }),
        endpoint: counted.at,
      },
      metadata: { kind: counted.kind, signIn, client, result: counted.result },
      hostname: 'web',
      pid: process.pid,
    },
  ]).catch(() => undefined);
}

/** Runs a route's handler and counts the call with the status it answered. */
export async function countRoute(request: Request, at: CountedRoute, handle: () => Promise<Response>): Promise<Response> {
  const caller = callerOf(request);
  const { method } = request;
  try {
    const response = await handle();
    count({ kind: 'route', at, method, result: String(response.status) }, caller);
    return response;
  } catch (error) {
    count({ kind: 'route', at, method, result: 'threw' }, caller);
    throw error;
  }
}

export const countCreated = (at: CreationPoint, caller: Caller): void => count({ kind: 'created', at, result: 'created' }, caller);
export const countNotCreated = (at: CreationPoint, caller: Caller): void => count({ kind: 'created', at, result: 'failed' }, caller);
