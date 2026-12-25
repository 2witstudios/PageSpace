import { describe, expect, it } from 'vitest';
import { describeHeldRoles, describeRoleHolders, removedRolesMessage, roleHoldersOf, roleInUseMessage } from '../role-holders-core';

const NOBODY = { people: 0, agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 };

describe('role holders in words', () => {
  it.each([
    [NOBODY, null],
    [{ ...NOBODY, people: 1 }, '1 person'],
    [{ ...NOBODY, people: 2, agents: 1 }, '2 people and 1 agent'],
    [{ people: 1, agents: 2, apiKeys: 1, invites: 3, shareLinks: 1 }, '1 person, 2 agents, 1 API key, 3 open invites and 1 share link'],
  ])('should name only the kinds that hold it: %j', (holders, text) => {
    expect(describeRoleHolders(holders)).toBe(text);
  });

  it('should say how to go on, and nothing for a role nobody holds', () => {
    expect(roleInUseMessage({ ...NOBODY, agents: 1 })).toBe('This role is in use by 1 agent. Give them another role first, or delete it in the drive settings.');
    expect(roleInUseMessage(NOBODY)).toBeNull();
  });

  it('should read the holders only from an answer that says the role is in use', () => {
    expect(roleHoldersOf({ code: 'role_in_use', holders: { people: 1 } })).toEqual({ people: 1 });
    for (const answer of [undefined, null, 'x', {}, { code: 'role_in_use' }, { code: 'org_policy', holders: { people: 1 } }]) expect(roleHoldersOf(answer)).toBeNull();
  });

  it('should name each role with its holders', () => {
    const roles = [{ name: 'Readers', holders: { people: 2 } }, { name: 'Bots', holders: { agents: 1, apiKeys: 1 } }];
    expect(describeHeldRoles(roles)).toBe('Readers (2 people); Bots (1 agent and 1 API key)');
    expect(describeHeldRoles([])).toBeNull();
    expect(removedRolesMessage(roles)).toContain('not in the backup: Readers (2 people); Bots (1 agent and 1 API key).');
  });
});
