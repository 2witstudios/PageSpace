/**
 * `http_request` — an agent calls an external HTTPS API with one of its
 * ACCOUNTS (L2·G2; epic invariant 1, reference never value).
 *
 * The model names an account by id and describes the request. It never sees,
 * sends or receives the credential: the account authority decides whether this
 * caller may use this account for this exact request (`authorize`), signs a
 * one-use grant, and the separate credential plane attaches the key, sends the
 * request to the pinned origin only, and hands back a filtered view. The tool
 * result carries the account id and that view — nothing about the account and
 * never a value (`toHttpRequestToolResult`).
 *
 * Unknown generic requests need a person's approval of the exact request (or a
 * standing permission the person chose for that account); the result says so
 * and carries what the approval card renders. Offered only when the deployment
 * has configured the credential plane (`filterToolsForAgentAccounts`).
 */
import { tool } from 'ai';
import { z } from 'zod';
import type { AgentPageId, ConversationId, RunId, SessionId, UserId } from '@pagespace/lib/agent-accounts/grant';
import { toHttpRequestToolResult, type HttpRequestToolResult } from '@pagespace/lib/agent-accounts/to-http-request-tool-result';
import { toSshToolResult } from '@pagespace/lib/agent-accounts/ssh/to-ssh-tool-result';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import type { ToolExecutionContext } from '../core/types';
import { toolActor } from './actor-permissions';

const MAX_BODY_CHARS = 1_000_000;
/** What a generic request carries (no provider registry entries yet): anything else is dropped before digesting. */
const PROJECTED_HEADERS = new Set(['accept', 'content-type', 'content-length']);

/** An origin as a person reads it: the default port is implied. */
const siteOf = (origin: string) => origin.replace(/:443$/, '');

/** The run's caller, built the same way for every account tool (`browser_login` too). */
export function callerOf(context: ToolExecutionContext) {
  context.turnId ??= crypto.randomUUID();
  const agentPageId = context.chatSource?.type === 'page' ? (context.chatSource.agentPageId ?? null) : null;
  return {
    actorUserId: context.userId as UserId,
    actingHumanUserId: context.userId as UserId,
    // A live session only when a person is driving this run; an agent-to-agent or scheduled run is unattended.
    sessionId: context.requestOrigin === 'agent' ? null : ((context.authSessionId ?? null) as SessionId | null),
    agentPageId: agentPageId as AgentPageId | null,
    conversationId: (context.conversationId ?? `conversation-${context.turnId}`) as ConversationId,
    runId: context.turnId as RunId,
    callerCeiling: { allowedDriveIds: context.mcpAllowedDriveIds ?? [], originatingMcpTokenId: context.mcpTokenId ?? null },
  };
}

export type AccountRequestInput = {
  readonly accountId: string;
  readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
};

/**
 * One account request for this run's caller: what `http_request` does, and
 * the ONLY thing a script's request through the account relay does (ADR 0012).
 * One function, so the two can never authorize differently.
 */
export async function sendAccountRequest(context: ToolExecutionContext | undefined, { accountId, method, url, headers, body }: AccountRequestInput): Promise<HttpRequestToolResult> {
  const authority = getAccountAuthority();
  if (context?.userId === undefined || authority === null) {
    return toHttpRequestToolResult({ accountId, result: { ok: false, reason: 'account_unavailable' } });
  }
  const result = await authority.requestOperation({
    actor: toolActor(context),
    caller: callerOf(context),
    accountId,
    request: { channel: 'http-executor', method, url, headers: { ...(headers ?? {}) }, body: new TextEncoder().encode(body ?? '') },
  });
  const droppedHeaders = Object.keys(headers ?? {}).filter((name) => !PROJECTED_HEADERS.has(name.trim().toLowerCase()));
  return toHttpRequestToolResult({ accountId, result, droppedHeaders });
}

export const httpRequestTools = {
  list_accounts: tool({
    description: `List the accounts you can use with http_request (API keys, tokens, Google), ssh_exec (SSH servers, sites shown as ssh://host:port) and browser_login (website logins, kind "login"): each account's id, name, kind and the sites it works with. Never returns a key or password. Use it to find the accountId for a site the person mentioned.`,
    inputSchema: z.object({}),
    execute: async (_input, { experimental_context }) => {
      const context = experimental_context as ToolExecutionContext | undefined;
      const authority = getAccountAuthority();
      if (context?.userId === undefined || authority === null) return { accounts: [] };
      const agentPageId = context.chatSource?.type === 'page' ? (context.chatSource.agentPageId ?? null) : null;
      const listed = await authority.listAccounts({
        actor: toolActor(context),
        owner: agentPageId === null ? { kind: 'user' } : { kind: context.isOwnerImagoTurn ? 'imago' : 'agent_page', agentPageId },
        // A drive-scoped credential never sees accounts outside its drives (second review MED-2).
        allowedDriveIds: context.mcpAllowedDriveIds ?? [],
      });
      return {
        accounts: (listed ?? [])
          .filter((account) => account.status === 'active')
          .map((account) => ({
            accountId: account.id,
            name: account.name,
            provider: account.providerSlug ?? undefined,
            // A website login is used only through browser_login; the agent learns its username, never its password.
            kind: account.kind === 'password' ? 'login' : undefined,
            username: account.kind === 'password' ? (account.loginName ?? undefined) : undefined,
            // Whether the person has a saved sign-in browser_login will reuse (never the sign-in itself).
            signedInUntil: account.kind === 'password' && account.signedInUntil !== null ? new Date(account.signedInUntil).toISOString() : undefined,
            sites: account.allowedOrigins.map(siteOf),
            ready: account.ready,
          })),
      };
    },
  }),

  http_request: tool({
    description: `Make an HTTPS request to an external API using one of this agent's accounts (added by a person in the agent's Accounts settings, or in their personal settings for the global assistant). Pass the account id (list_accounts shows them), never a key: the account supplies its own credential, so do not set Authorization, Cookie or Host. Only the account's allowed origins can be reached, redirects are not followed, and credential-like values are removed from what comes back. Requests may need a person's approval first; if the result says approval_required, ask the person to approve it, then repeat the identical request. A Google account (provider "google") calls Google's own APIs as that Google user: Gmail at https://gmail.googleapis.com/gmail/v1/users/me/... (to send, POST {"raw": "<base64url RFC 2822 message>"} to /gmail/v1/users/me/messages/send), Calendar at https://www.googleapis.com/calendar/v3/..., Drive at https://www.googleapis.com/drive/v3/... — only the services the person connected. Sending mail, deleting and sharing always need the person's approval. For many calls (paging, bulk reads, loops), write a script and run it with bash, listing the account ids in its accounts field: the script makes these same requests itself and only what it prints comes back.`,
    inputSchema: z.object({
      accountId: z.string().min(1).max(64).describe('The id of the account to use, as listed in the agent settings.'),
      method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
      url: z.string().min(1).max(4_096).describe('The full https:// URL on one of the account’s allowed origins.'),
      headers: z.record(z.string(), z.string()).optional().describe('Extra request headers such as accept or content-type. Never credentials.'),
      body: z.string().max(MAX_BODY_CHARS).optional().describe('The request body as text (for example JSON).'),
    }),
    execute: async (input, { experimental_context }) => sendAccountRequest(experimental_context as ToolExecutionContext | undefined, input),
  }),

  ssh_exec: tool({
    description: `Run ONE shell command on a server, using one of this agent's SSH accounts (added by a person, who confirmed the server's host key and installed the account's public key). Pass the account id (list_accounts shows SSH accounts with an ssh:// site), never a key or password: the credential service holds the key, connects only to that one server and only if it presents the confirmed host key. The command runs non-interactively (no TTY) with a 60-second limit; output is capped and credential-like values are removed. Each command needs a person's approval unless they allowed commands without asking; if the result says approval_required, ask them to approve the exact command, then run the identical command again. Prefer read-only commands, and say what a command will change before running it.`,
    inputSchema: z.object({
      accountId: z.string().min(1).max(64).describe('The id of the SSH account to use.'),
      command: z.string().min(1).max(8_192).describe('The exact shell command to run on the server.'),
      stdin: z.string().max(262_144).optional().describe('Text to send to the command on standard input.'),
    }),
    execute: async ({ accountId, command, stdin }, { experimental_context }) => {
      const context = experimental_context as ToolExecutionContext | undefined;
      const authority = getAccountAuthority();
      if (context?.userId === undefined || authority === null) return toSshToolResult({ accountId, result: { ok: false, reason: 'account_unavailable' } });
      const result = await authority.requestSshCommand({ actor: toolActor(context), caller: callerOf(context), accountId, command, stdin: stdin ?? '' });
      return toSshToolResult({ accountId, result });
    },
  }),
};
