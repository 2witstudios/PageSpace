// @vitest-environment node
/**
 * BYOK (ADR 0009 I6) for saved tools: on the person's own key an org's drive in view is
 * out of reach, so its saved tools (descriptions and input schemas, which tool_search
 * returns to the model) must not load. Personal tools and non-org drives are unaffected.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { addCallableToolsForTurn, drivePolicyOrgId } = vi.hoisted(() => ({
  addCallableToolsForTurn: vi.fn(async (input: { tools: unknown }) => input.tools),
  drivePolicyOrgId: vi.fn(async (_driveId: string): Promise<string | null> => null),
}));

vi.mock('@pagespace/db/db', () => ({
  db: { query: { commands: { findMany: vi.fn().mockResolvedValue([]) } } },
}));
vi.mock('@/lib/ai/core/callable-tool-surface', () => ({ addCallableToolsForTurn }));
vi.mock('@pagespace/lib/permissions/actor-authentication', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/actor-authentication')>()),
  drivePolicyOrgId,
}));

import { selectAssistantTools } from '../assistant-surface';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const baseInput = {
  actor: credentialActor('user_byok', null),
  readOnly: false,
  webSearch: false,
  imageGen: false,
  isAdmin: false,
  sandboxTierEligible: true,
  driveScoped: false,
  commandDriveId: 'drv_view',
};

const loadedDrive = () => (addCallableToolsForTurn.mock.calls.at(-1)?.[0] as unknown as { driveId: string | null }).driveId;

describe('selectAssistantTools — saved tools on the person\'s own key', () => {
  beforeEach(() => {
    addCallableToolsForTurn.mockClear();
    drivePolicyOrgId.mockReset();
  });

  it('given an org drive in view on the person\'s own key, should load no drive tools from it', async () => {
    drivePolicyOrgId.mockResolvedValue('org_1');
    await selectAssistantTools({ ...baseInput, modelKeySource: 'user_key' });
    expect(loadedDrive()).toBeNull();
  });

  it('given a non-org drive on the person\'s own key, should load its tools', async () => {
    drivePolicyOrgId.mockResolvedValue(null);
    await selectAssistantTools({ ...baseInput, modelKeySource: 'user_key' });
    expect(loadedDrive()).toBe('drv_view');
  });

  it('given the managed key, should load the org drive\'s tools without asking about the org', async () => {
    drivePolicyOrgId.mockResolvedValue('org_1');
    await selectAssistantTools({ ...baseInput, modelKeySource: 'managed' });
    expect(loadedDrive()).toBe('drv_view');
    expect(drivePolicyOrgId).not.toHaveBeenCalled();
  });

  it('given a token scoped to other drives, should load no tools from the drive in view', async () => {
    drivePolicyOrgId.mockResolvedValue(null);
    await selectAssistantTools({ ...baseInput, modelKeySource: 'managed', allowedDriveIds: ['drv_other'] });
    expect(loadedDrive()).toBeNull();
    await selectAssistantTools({ ...baseInput, modelKeySource: 'managed', allowedDriveIds: ['drv_view'] });
    expect(loadedDrive()).toBe('drv_view');
  });
});
