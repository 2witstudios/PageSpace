import { describe, it, expect } from 'vitest';
import { browserSessionFor } from '../browser-session-for';

describe('browserSessionFor — the browser session a tool call operates, and who it is billed to', () => {
  it('WAL-2 (partial) review #2760 P2-1: Ben driving Priya\'s agent bills the browser to BEN (the actor), on Priya\'s machine', () => {
    const asPriya = browserSessionFor({ userId: 'priya', tenantId: 't1', driveId: 'drive-1', ownerId: 'priya', conversationId: 'conv-1', agentPageId: 'agent-1' });
    const asBen = browserSessionFor({ userId: 'ben', tenantId: 't1', driveId: 'drive-1', ownerId: 'priya', conversationId: 'conv-1', agentPageId: 'agent-1' });

    expect(asBen.billing).toEqual({ driveId: 'drive-1', ownerId: 'priya', actorId: 'ben', agentPageId: 'agent-1', conversationId: 'conv-1', automationRef: null });
    // Review of #3050, item 1: a browser can be signed in to a site for one person, so each person acting in a
    // shared conversation gets their own session — on the same machine (Priya's agent), billed to whoever acts.
    expect(asBen.sessionId).not.toBe(asPriya.sessionId);
    expect(asBen.machineId).toBe(asPriya.machineId);
    expect(asBen.agentId).toBe('agent-1');
  });

  it('a global (driveless) context is the acting user\'s own session and bill', () => {
    const own = browserSessionFor({ userId: 'ben', tenantId: 't1', conversationId: 'conv-2' });
    expect(own.billing).toEqual({ driveId: null, ownerId: 'ben', actorId: 'ben', agentPageId: null, conversationId: 'conv-2', automationRef: null });
    expect(own.agentId).toBe('global:ben');
  });

  it('SPEND-10 (partial) a browser opened by a run with no person present is billed as that automation', () => {
    const run = browserSessionFor({ userId: 'marcus', tenantId: 't1', driveId: 'drive-1', ownerId: 'lena', conversationId: 'conv-3', agentPageId: 'agent-1', automationRef: 'workflow:wf-digest' });
    expect(run.billing.automationRef).toBe('workflow:wf-digest');
  });

  it('one agent\'s conversations share its browser machine; another agent or owner never does', () => {
    const base = { userId: 'priya', tenantId: 't1', driveId: 'drive-1', ownerId: 'priya', agentPageId: 'agent-1' };
    const first = browserSessionFor({ ...base, conversationId: 'conv-1' });
    const second = browserSessionFor({ ...base, conversationId: 'conv-2' });
    const otherAgent = browserSessionFor({ ...base, conversationId: 'conv-1', agentPageId: 'agent-2' });
    const otherOwner = browserSessionFor({ ...base, conversationId: 'conv-1', ownerId: 'ben' });

    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.machineId).toBe(first.machineId);
    expect(new Set([first.machineId, otherAgent.machineId, otherOwner.machineId]).size).toBe(3);
  });
});
