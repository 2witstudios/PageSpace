import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolSet } from 'ai';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const { eligibility, login, accounts } = vi.hoisted(() => ({ eligibility: vi.fn(), login: vi.fn(), accounts: vi.fn() }));
vi.mock('@/lib/ai/core/sandbox-tool-eligibility', () => ({ resolveSandboxToolEligibilityForConversation: eligibility }));
vi.mock('@/lib/agent-accounts/login-account-availability', () => ({ hasUsableLoginAccount: login }));
vi.mock('@/lib/agent-accounts/agent-accounts-config', () => ({ isAgentAccountsConfigured: accounts }));

import { selectPageAgentTools } from '../page-agent-tools';

const registry = Object.fromEntries(
  ['read_page', 'create_page', 'create_drive', 'web_search', 'generate_image', 'bash', 'spawn_session', 'browser_login', 'http_request', 'show_page', 'list_panes'].map((name) => [name, {}]),
) as unknown as ToolSet;
const off = { readOnly: false, webSearch: false, imageGen: false };
const select = async ({ agent = {}, switches = {}, ...over }: { agent?: object; switches?: object; [key: string]: unknown } = {}) => Object.keys(await selectPageAgentTools({
  registry, agent: { pageId: 'agent', enabledTools: null, sandboxEnabled: false, ...agent }, switches: { ...off, ...switches },
  conversationId: 'c1', actor: credentialActor('u1', null), isAdmin: false, driveScoped: false, presentationHost: null, ...over,
})).sort();

beforeEach(() => {
  vi.clearAllMocks();
  eligibility.mockResolvedValue(true);
  login.mockResolvedValue(true);
  accounts.mockReturnValue(true);
});

describe('selectPageAgentTools', () => {
  it('gives an agent with no saved list every tool but the composer’s, the sandbox’s and those needing a screen', async () => {
    expect(await select()).toEqual(['create_drive', 'create_page', 'http_request', 'read_page']);
    expect(eligibility).not.toHaveBeenCalled();
  });

  it('gives an agent with a saved list no tool outside it, and one with an empty list none', async () => {
    expect(await select({ agent: { enabledTools: ['read_page', 'bash'] } })).toEqual(['read_page']);
    expect(await select({ agent: { enabledTools: [] } })).toEqual([]);
  });

  it('gives web search by its switch alone, and image generation by its switch to an administrator', async () => {
    const enabledTools = ['read_page', 'web_search', 'generate_image'];
    expect(await select({ agent: { enabledTools } })).toEqual(['read_page']);
    expect(await select({ agent: { enabledTools: ['read_page'] }, switches: { webSearch: true, imageGen: true } })).toEqual(['read_page', 'web_search']);
    expect(await select({ agent: { enabledTools: [] }, switches: { imageGen: true }, isAdmin: true })).toEqual(['generate_image']);
  });

  it('gives nothing that writes when read-only, image generation included', async () => {
    expect(await select({ switches: { readOnly: true, webSearch: true, imageGen: true }, isAdmin: true })).toEqual(['read_page', 'web_search']);
  });

  it('gives the sandbox when it is on and the payer’s plan covers it, and only its free part when it does not', async () => {
    const agent = { enabledTools: ['bash', 'spawn_session', 'browser_login'], sandboxEnabled: true };
    expect(await select({ agent })).toEqual(['bash', 'browser_login', 'spawn_session']);
    login.mockResolvedValue(false);
    expect(await select({ agent })).toEqual(['bash', 'spawn_session']);
    eligibility.mockResolvedValue(false);
    expect(await select({ agent })).toEqual(['spawn_session']);
    expect(eligibility).toHaveBeenLastCalledWith('c1', 'page', expect.objectContaining({ userId: 'u1' }));
  });

  it('leaves out account tools the deployment has not set up, and account-level ones for a drive-scoped credential', async () => {
    accounts.mockReturnValue(false);
    expect(await select({ driveScoped: true })).toEqual(['create_page', 'read_page']);
  });

  it('adds the caller’s saved tools to what the sandbox gates left', async () => {
    const addSavedTools = vi.fn(async (tools: ToolSet) => ({ ...tools, tool__mine: {} }) as unknown as ToolSet);
    expect(await select({ agent: { enabledTools: ['read_page', 'bash'] }, addSavedTools })).toEqual(['read_page', 'tool__mine']);
    expect(Object.keys(addSavedTools.mock.calls[0][0])).toEqual(['read_page']);
  });
});
