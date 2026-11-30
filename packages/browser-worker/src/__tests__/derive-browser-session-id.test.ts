import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { deriveBrowserMachineId, deriveBrowserSessionId } from '../derive-browser-session-id.js';

const base = { tenantId: 'tenant-1', ownerId: 'user-1', agentId: 'agent-page-1', conversationId: 'conv-1', actingUserId: 'user-1' };

describe('deriveBrowserSessionId', () => {
  it('names one session per tenant, owner, agent and conversation, the same way every time', () => {
    const id = deriveBrowserSessionId(base);
    assert({
      given: 'the same coordinates twice',
      should: 'give the same bws_ id of 40 hex characters',
      actual: [id === deriveBrowserSessionId({ ...base }), /^bws_[0-9a-f]{40}$/.test(id)],
      expected: [true, true],
    });
  });

  it('never lets two principals share a browser', () => {
    const variants = [
      { ...base, tenantId: 'tenant-2' },
      { ...base, ownerId: 'user-2' },
      { ...base, agentId: 'agent-page-2' },
      { ...base, conversationId: 'conv-2' },
      // Another person driving the same shared conversation gets their own browser (a login is one person's).
      { ...base, actingUserId: 'user-3' },
      { ...base, tenantId: 'tenant-1user-1', ownerId: '' },
    ];
    const ids = new Set([deriveBrowserSessionId(base), ...variants.map((v) => deriveBrowserSessionId(v))]);
    assert({
      given: 'coordinates differing in any one field, including a concatenation collision attempt',
      should: 'give a different id for each',
      actual: ids.size,
      expected: variants.length + 1,
    });
  });
});

describe('deriveBrowserMachineId', () => {
  const machine = { tenantId: 'tenant-1', ownerId: 'user-1', agentId: 'agent-page-1' };

  it('gives every conversation of one agent the same machine, and every other principal a different one', () => {
    const id = deriveBrowserMachineId(machine);
    const others = [
      { ...machine, tenantId: 'tenant-2' },
      { ...machine, ownerId: 'user-2' },
      { ...machine, agentId: 'agent-page-2' },
      { ...machine, tenantId: 'tenant-1user-1', ownerId: '' },
    ].map(deriveBrowserMachineId);
    assert({
      given: 'the same (tenant, owner, agent), and variants differing in one field',
      should: 'give one stable bwm_ id, distinct from every variant and from the session ids',
      actual: {
        shape: /^bwm_[0-9a-f]{40}$/.test(id),
        stable: id === deriveBrowserMachineId({ ...machine }),
        distinct: new Set([id, ...others]).size,
        notASession: id.slice(4) !== deriveBrowserSessionId({ ...machine, conversationId: '', actingUserId: '' }).slice(4),
      },
      expected: { shape: true, stable: true, distinct: 5, notASession: true },
    });
  });
});
