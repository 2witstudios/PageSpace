/**
 * ADR 0012 — `createAccountRelayResolver`: the web process's admission for a
 * `bash` call that names accounts. It reads the facts (deployment, the agent's
 * allowlist, the substrate, who can run code in the sandbox), asks the pure
 * `decideRelayAdmission`, and on admission hands the runner a `forward` that is
 * the SAME `sendAccountRequest` the `http_request` tool uses, for this turn's
 * context — so a script can never be authorized differently from the agent.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';
import type { HttpRequestToolResult } from '@pagespace/lib/agent-accounts/to-http-request-tool-result';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { createAccountRelayResolver, type AccountRelayFacts } from '../account-relay';

const ctx: SandboxActorContext = { userId: 'u1', tenantId: 't1', conversationId: 'c1', actorEmail: 'u1@example.com', tier: 'pro' };
const context = { userId: 'u1', enabledTools: null } as unknown as ToolExecutionContext;
const sent: HttpRequestToolResult = { ok: true, accountId: 'acct_1', status: 200, headers: {}, body: '{}', bodyOmitted: null, truncated: false, redacted: false };

function facts(over: Partial<AccountRelayFacts> = {}): AccountRelayFacts {
  return {
    accountsConfigured: () => true,
    findSession: async () => ({ ownerId: 'u1', driveId: null }),
    drivePrincipals: async () => ['u1'],
    send: vi.fn(async () => sent),
    ...over,
  };
}

describe('createAccountRelayResolver', () => {
  it('given the actor’s own driveless session, should admit and forward each request through send with this turn’s context', async () => {
    const deps = facts();
    const resolved = await createAccountRelayResolver(deps)({ ctx, context, accountIds: ['acct_1'] });
    if (!resolved.ok) throw new Error(resolved.reason);
    const result = await resolved.relay.forward({ accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/', headers: {}, body: '' });
    expect({ accountIds: resolved.relay.accountIds, result, calls: vi.mocked(deps.send).mock.calls }).toEqual({
      accountIds: ['acct_1'],
      result: sent,
      calls: [[context, { accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/', headers: {}, body: '' }]],
    });
  });

  it('given a script’s request that waits for approval, should keep its body out of what the script and the chat get', async () => {
    const waiting = {
      ok: false, accountId: 'acct_1', error: 'approval_required', message: '',
      approval: { accountId: 'acct_1', requestDigest: 'd', stepUp: false, subject: { headline: 'POST', bodyBytes: 7, body: { kind: 'text', type: 'text/plain', text: 'private' }, mail: { kind: 'message', text: { text: 'private' } } } },
    } as unknown as HttpRequestToolResult;
    const resolved = await createAccountRelayResolver(facts({ send: async () => waiting }))({ ctx, context, accountIds: ['acct_1'] });
    if (!resolved.ok) throw new Error(resolved.reason);
    const result = await resolved.relay.forward({ accountId: 'acct_1', method: 'POST', url: 'https://api.example.com/', headers: {}, body: 'private' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(result).toMatchObject({ approval: { requestDigest: 'd', subject: { headline: 'POST', bodyBytes: 7, body: { kind: 'from_script', type: 'text/plain' } } } });
  });

  it('given a drive session in a drive with another member, should refuse as a shared sandbox', async () => {
    const resolve = createAccountRelayResolver(facts({ findSession: async () => ({ ownerId: 'u1', driveId: 'd1' }), drivePrincipals: async () => ['u1', 'u2'] }));
    expect(await resolve({ ctx, context, accountIds: ['acct_1'] })).toEqual({ ok: false, reason: 'relay_shared_sandbox' });
  });

  it('given no session yet in a page agent’s drive, should judge the drive the session will be created in', async () => {
    const drivePrincipals = vi.fn(async () => ['u1', 'u2']);
    const resolve = createAccountRelayResolver(facts({ findSession: async () => null, drivePrincipals }));
    const actual = await resolve({ ctx: { ...ctx, driveId: 'd9' }, context, accountIds: ['acct_1'] });
    expect({ actual, asked: drivePrincipals.mock.calls }).toEqual({ actual: { ok: false, reason: 'relay_shared_sandbox' }, asked: [['d9']] });
  });

  it('given a persistent environment target, should judge that environment’s drive', async () => {
    const drivePrincipals = vi.fn(async () => ['u1']);
    const resolve = createAccountRelayResolver(facts({ drivePrincipals }));
    const target = { ...ctx, environment: { id: 'env1', kind: 'environment' as const, label: 'Build box', driveId: 'd7', substrate: 'sprite' as const } };
    const actual = await resolve({ ctx: target, context, accountIds: ['acct_1'] });
    expect({ ok: actual.ok, asked: drivePrincipals.mock.calls }).toEqual({ ok: true, asked: [['d7']] });
  });

  it('given a local environment (named or the session’s own), should refuse as an unsupported substrate', async () => {
    const resolve = createAccountRelayResolver(facts());
    const named = { ...ctx, environment: { id: 'env1', kind: 'environment' as const, label: 'Laptop', driveId: null, substrate: 'local' as const } };
    const own = { ...ctx, sessionEnvironment: { envId: 'env1', name: 'Laptop', substrate: 'local' as const, machineLabel: 'Laptop' } };
    const actual = [await resolve({ ctx: named, context, accountIds: ['acct_1'] }), await resolve({ ctx: own, context, accountIds: ['acct_1'] })];
    expect(actual).toEqual([{ ok: false, reason: 'relay_unsupported_substrate' }, { ok: false, reason: 'relay_unsupported_substrate' }]);
  });

  it('given an agent whose allowlist omits http_request, should refuse', async () => {
    const resolve = createAccountRelayResolver(facts());
    const restricted = { ...context, enabledTools: ['bash'] } as ToolExecutionContext;
    expect(await resolve({ ctx, context: restricted, accountIds: ['acct_1'] })).toEqual({ ok: false, reason: 'relay_accounts_unavailable' });
  });

  it('given a deployment without the credential plane, should refuse', async () => {
    const resolve = createAccountRelayResolver(facts({ accountsConfigured: () => false }));
    expect(await resolve({ ctx, context, accountIds: ['acct_1'] })).toEqual({ ok: false, reason: 'relay_accounts_unavailable' });
  });
});
