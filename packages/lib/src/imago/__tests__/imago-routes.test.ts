import { describe, it, expect } from 'vitest';
import { imagoPathForClassic, isImagoServed } from '../imago-routes';
import { agentMessagePath } from '../../notifications/agent-message-path';

describe('imagoPathForClassic', () => {
  it.each([
    // Classic home
    ['/dashboard', '/imago'],
    ['/dashboard/', '/imago'],
    // Cross-drive sections → Imago's account area
    ['/dashboard/channels', '/imago/account/messages'],
    ['/dashboard/tasks', '/imago/account/tasks'],
    ['/dashboard/calendar', '/imago/account/calendar'],
    ['/dashboard/activity', '/imago/account/activity'],
    ['/dashboard/trash', '/imago/account/trash'],
    ['/dashboard/agents', '/imago/account/agents'],
    ['/dashboard/connections', '/imago/account/connections'],
    ['/dashboard/storage', '/imago/account/storage'],
    ['/dashboard/drives', '/imago/account/drives'],
    // Channels and DMs
    ['/dashboard/channels/page1', '/imago/p/page1'],
    ['/dashboard/dms', '/imago/dm'],
    ['/dashboard/dms/new', '/imago/dm/new'],
    ['/dashboard/dms/conv1', '/imago/dm/conv1'],
    // A drive and its pages
    ['/dashboard/drive1', '/imago/drive1'],
    ['/dashboard/drive1/page1', '/imago/drive1/files/page1'],
    ['/dashboard/drive1/pages/page1', '/imago/drive1/files/page1'],
    ['/dashboard/drive1/files', '/imago/drive1/files'],
    ['/dashboard/drive1/files/folder1', '/imago/drive1/files/folder1'],
    ['/dashboard/drive1/files/folder1/ignored', '/imago/drive1/files/folder1'],
    // A drive's tools
    ['/dashboard/drive1/channels', '/imago/drive1/messages'],
    ['/dashboard/drive1/channels/page1', '/imago/drive1/messages/page1'],
    ['/dashboard/drive1/tasks', '/imago/drive1/tasks'],
    ['/dashboard/drive1/tasks/page1', '/imago/drive1/tasks/page1'],
    ['/dashboard/drive1/tasks/view/today', '/imago/drive1/tasks/view/today'],
    ['/dashboard/drive1/tasks/page1/ignored', '/imago/drive1/tasks/page1'],
    ['/dashboard/drive1/files/browse/folder1/folder2', '/imago/drive1/files/browse/folder1/folder2'],
    ['/dashboard/drive1/agents', '/imago/drive1/agents'],
    ['/dashboard/drive1/calendar', '/imago/drive1/calendar/view'],
    ['/dashboard/drive1/workflows', '/imago/drive1/workflows/view'],
    ['/dashboard/drive1/activity', '/imago/drive1/activity/view'],
    ['/dashboard/drive1/trash', '/imago/drive1/trash/view'],
    ['/dashboard/drive1/members', '/imago/drive1/members/all'],
    ['/dashboard/drive1/members/invite', '/imago/drive1/members/invite'],
    ['/dashboard/drive1/members/user1', '/imago/drive1/members/user1'],
    // Drive settings
    ['/dashboard/drive1/settings', '/imago/drive1/settings'],
    ['/dashboard/drive1/settings/general', '/imago/drive1/settings/general'],
    ['/dashboard/drive1/settings/backups', '/imago/drive1/settings/backups'],
    ['/dashboard/drive1/settings/commands', '/imago/drive1/settings/commands'],
    ['/dashboard/drive1/settings/context', '/imago/drive1/settings/context'],
    ['/dashboard/drive1/settings/danger', '/imago/drive1/settings/danger'],
    ['/dashboard/drive1/settings/domains', '/imago/drive1/settings/domains'],
    ['/dashboard/drive1/settings/integrations', '/imago/drive1/settings/integrations'],
    ['/dashboard/drive1/settings/roles', '/imago/drive1/settings/roles'],
    ['/dashboard/drive1/settings/wallet', '/imago/drive1/settings/wallet'],
    ['/dashboard/drive1/settings/environments', '/imago/drive1/settings/environments'],
    // Account settings
    ['/settings', '/imago/account'],
    ['/settings/', '/imago/account'],
    ['/settings/account', '/imago/account/profile'],
    ['/settings/agent-accounts', '/imago/account/agent-accounts'],
    ['/settings/agents', '/imago/account/claimed-agents'],
    ['/settings/ai', '/imago/account/ai'],
    ['/settings/backups', '/imago/account/backups'],
    ['/settings/backups/backup1/snapshot', '/imago/account/backups/backup1/snapshot'],
    ['/settings/billing', '/imago/account/billing'],
    ['/settings/commands', '/imago/account/commands'],
    ['/settings/display', '/imago/account/display'],
    ['/settings/hotkeys', '/imago/account/hotkeys'],
    ['/settings/integrations', '/imago/account/integrations'],
    ['/settings/integrations/google-calendar', '/imago/account/integrations/google-calendar'],
    ['/settings/legal/oss-licenses', '/imago/account/legal/oss-licenses'],
    ['/settings/local-envs', '/imago/account/local-envs'],
    ['/settings/local-envs/connect', '/imago/account/local-envs/connect'],
    ['/settings/local-envs/connect/code1', '/imago/account/local-envs/connect/code1'],
    ['/settings/local-mcp', '/imago/account/local-mcp'],
    ['/settings/mcp', '/imago/account/mcp'],
    ['/settings/notifications', '/imago/account/notifications'],
    ['/settings/personalization', '/imago/account/personalization'],
    ['/settings/plan', '/imago/account/plan'],
    ['/settings/privacy', '/imago/account/privacy'],
    ['/settings/usage', '/imago/account/usage'],
    ['/settings/usage/wallets', '/imago/account/wallets'],
    // Classic's pages outside /dashboard and /settings
    ['/account', '/imago/account/profile'],
    ['/notifications', '/imago/notifications'],
    ['/orgs/org1/drives', '/imago/orgs/org1/drives'],
    ['/orgs/org1/settings', '/imago/orgs/org1/settings'],
    ['/orgs/org1/settings/attention', '/imago/orgs/org1/settings/attention'],
    ['/orgs/org1/settings/audit', '/imago/orgs/org1/settings/audit'],
    ['/orgs/org1/settings/billing', '/imago/orgs/org1/settings/billing'],
    ['/orgs/org1/settings/danger', '/imago/orgs/org1/settings/danger'],
    ['/orgs/org1/settings/drives', '/imago/orgs/org1/settings/drives'],
    ['/orgs/org1/settings/general', '/imago/orgs/org1/settings/general'],
    ['/orgs/org1/settings/members', '/imago/orgs/org1/settings/members'],
    ['/orgs/org1/settings/policies', '/imago/orgs/org1/settings/policies'],
    ['/orgs/org1/settings/security', '/imago/orgs/org1/settings/security'],
  ])('given %s, should map to %s', (classic, imago) => {
    expect(imagoPathForClassic(classic)).toBe(imago);
  });

  // Nothing stays on classic (IMX-4.5): a path with no screen of its own opens its nearest parent.
  it.each([
    ['/dashboard/drive1/settings/general/extra', '/imago/drive1/settings/general'],
    ['/dashboard/drive1/settings/unknown', '/imago/drive1/settings'],
    ['/dashboard/drive1/page1/extra', '/imago/drive1/files/page1'],
    ['/dashboard/drive1/pages', '/imago/drive1'],
    ['/dashboard/drive1/members/user1/extra', '/imago/drive1/members/user1'],
    ['/dashboard/drive1/calendar/extra', '/imago/drive1/calendar/view'],
    ['/dashboard/drive1/channels/page1/extra', '/imago/drive1/messages/page1'],
    ['/dashboard/tasks/extra', '/imago/account/tasks'],
    ['/dashboard/dms/conv1/extra', '/imago/dm/conv1'],
    ['/dashboard/channels/page1/extra', '/imago/p/page1'],
    ['/dashboard//page1', '/imago'],
    ['/dashboard/../etc', '/imago'],
    ['/settings/unknown', '/imago/account'],
    ['/settings/../etc', '/imago/account'],
    ['/settings/backups/backup1', '/imago/account/backups'],
    ['/settings/legal', '/imago/account/legal'],
    ['/orgs', '/imago/account/organizations'],
    ['/orgs/org1', '/imago/orgs/org1/settings'],
    ['/orgs/org1/settings/unknown', '/imago/orgs/org1/settings'],
  ])('given %s, which has no screen of its own, should open %s', (classic, imago) => {
    expect(imagoPathForClassic(classic)).toBe(imago);
  });

  it.each([
    ['/dashboard/drive1/file1/view', 'a file\'s bytes, not a page'],
    ['/dashboardx', 'not classic'],
    ['/settingsx', 'not classic'],
    ['/account/profile', 'not a classic page'],
    ['/notifications/x', 'not a classic page'],
    ['/imago/drive1', 'already Imago'],
    ['/p/page1', 'a redirect of its own'],
    ['/auth/signin', 'an edge page'],
    ['/', 'the root'],
  ])('given %s (%s), should return null', (classic) => {
    expect(imagoPathForClassic(classic)).toBeNull();
  });

  it('given the create-organization link, should open Imago\'s organizations', () => {
    expect(imagoPathForClassic('/settings', '?createOrg=1')).toBe('/imago/account/organizations?createOrg=1');
  });

  it('given a link to one computer (settings/environments?env=), should open Imago\'s local environments (IMX-2.1)', () => {
    expect(imagoPathForClassic('/dashboard/drive1/settings/environments', '?env=env1')).toBe('/imago/account/local-envs?env=env1');
  });

  it('given an empty env, should open the drive\'s environments', () => {
    expect(imagoPathForClassic('/dashboard/drive1/settings/environments', '?env=')).toBe('/imago/drive1/settings/environments?env=');
  });

  it('given a query string, should keep it', () => {
    expect(imagoPathForClassic('/dashboard/drive1/page1', '?conversationId=c1&messageId=m1')).toBe(
      '/imago/drive1/files/page1?conversationId=c1&messageId=m1',
    );
  });

  it('given a query string without its leading ?, should keep it', () => {
    expect(imagoPathForClassic('/dashboard', 'welcome=true')).toBe('/imago?welcome=true');
  });

  it.each([
    ['/dashboard', '?c=conv1', '/imago/c/conv1'],
    ['/dashboard/', '?c=conv1&agent=a1', '/imago/c/conv1'],
    ['/dashboard', '?c=conv1&messageId=m1', '/imago/c/conv1'],
    ['/dashboard/drive1', '?c=conv1&welcome=true', '/imago/c/conv1?drive=drive1'],
  ])('given a conversation on home or a drive (%s%s), should open it at %s (IMX-4.6)', (path, search, imago) => {
    expect(imagoPathForClassic(path, search)).toBe(imago);
  });

  it.each([
    ['/dashboard', '?c=', '/imago'],
    ['/dashboard', '?c=..', '/imago'],
    ['/dashboard', '?c=%2F%2Fevil.example', '/imago'],
    ['/dashboard/drive1', '?c=a%2Fb&welcome=true', '/imago/drive1?welcome=true'],
    ['/dashboard/drive1/page1', '?c=conv1', '/imago/drive1/files/page1'],
    ['/dashboard/tasks', '?c=conv1&messageId=m1', '/imago/account/tasks'],
    ['/dashboard/dms', '?c=conv1', '/imago/dm'],
  ])('given no conversation to open there (%s%s), should open %s without it', (path, search, imago) => {
    expect(imagoPathForClassic(path, search)).toBe(imago);
  });

  it.each([
    ['/dashboard/drive1/agents', '?workspace=w1&c=conv1&agent=a1', '/imago/drive1/agents?workspace=w1&c=conv1&agent=a1'],
    ['/dashboard/agents', '?c=conv1', '/imago/account/agents?c=conv1'],
  ])('given an Agents console conversation (%s%s), should keep it in Imago', (path, search, imago) => {
    expect(imagoPathForClassic(path, search)).toBe(imago);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'given /dashboard/%s, should treat it as a drive id, never an inherited key',
    (key) => {
      expect(imagoPathForClassic(`/dashboard/${key}`)).toBe(`/imago/${key}`);
      expect(imagoPathForClassic(`/settings/${key}`)).toBe('/imago/account');
    },
  );

  it('given an encoded segment, should pass it through unchanged', () => {
    expect(imagoPathForClassic('/dashboard/drive%201/page1')).toBe('/imago/drive%201/files/page1');
  });
});

describe('isImagoServed', () => {
  it('given IMAGO_ENABLED "true", should be true', () => {
    expect(isImagoServed({ IMAGO_ENABLED: 'true' })).toBe(true);
  });

  it.each([undefined, '', 'false', 'TRUE', '1'])('given IMAGO_ENABLED %s, should be false', (value) => {
    expect(isImagoServed({ IMAGO_ENABLED: value })).toBe(false);
  });
});

// IMX-1.7: emails keep linking classic paths, so a click passes web's middleware (which
// keeps the query through sign-in) and is forwarded to Imago. Every shape the
// notification and form emails build must therefore have an Imago screen.
describe('the links PageSpace emails', () => {
  it.each([
    ['/dashboard/drive1', '', '/imago/drive1'],
    ['/dashboard/drive1/page1', '', '/imago/drive1/files/page1'],
    ['/dashboard/dms/conv1', '', '/imago/dm/conv1'],
    ['/dashboard/connections', '', '/imago/account/connections'],
    ['/dashboard/connections', '?tab=pending', '/imago/account/connections?tab=pending'],
  ])('given %s%s, should reach %s', (path, search, imago) => {
    expect(imagoPathForClassic(path, search)).toBe(imago);
  });

  it('given an agent message, should reach the agent page in Imago with the conversation', () => {
    const link = agentMessagePath({ driveId: 'drive1', agentPageId: 'agent1', conversationId: 'conv1', messageId: 'm1' });
    const [path, query] = link.split('?');
    expect(imagoPathForClassic(path, `?${query}`)).toBe('/imago/drive1/files/agent1?conversationId=conv1&messageId=m1');
  });
});
