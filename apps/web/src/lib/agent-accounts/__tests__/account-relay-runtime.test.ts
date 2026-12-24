/**
 * ADR 0012 admission clause 3: the principal set of a drive is its audience from
 * the permissions layer (via the membership service), never a local drive_members read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getDriveMemberUserIds } = vi.hoisted(() => ({ getDriveMemberUserIds: vi.fn<(driveId: string) => Promise<string[]>>() }));
vi.mock('@pagespace/lib/services/drive-member-service', () => ({ getDriveMemberUserIds }));
vi.mock('../account-authority-client', () => ({ getAccountAuthority: () => null }));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({ findSessionForConversation: async () => null }));
vi.mock('@/lib/ai/tools/http-request-tools', () => ({ sendAccountRequest: vi.fn() }));

import { readDrivePrincipals } from '../account-relay-runtime';

describe('readDrivePrincipals', () => {
  beforeEach(() => getDriveMemberUserIds.mockReset());

  it('given a drive audience, should return exactly its distinct members', async () => {
    getDriveMemberUserIds.mockResolvedValue(['u1', 'u2', 'u1']);
    expect({ actual: await readDrivePrincipals('d1'), asked: getDriveMemberUserIds.mock.calls }).toEqual({ actual: ['u1', 'u2'], asked: [['d1']] });
  });

  it('given a drive with no audience (missing drive), should return null so it is never treated as solo', async () => {
    getDriveMemberUserIds.mockResolvedValue([]);
    expect(await readDrivePrincipals('gone')).toBeNull();
  });
});
