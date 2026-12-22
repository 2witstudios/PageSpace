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
    ['/dashboard/drive1/tasks', '/imago/drive1/tasks'],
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
  ])('given %s, should map to %s', (classic, imago) => {
    expect(imagoPathForClassic(classic)).toBe(imago);
  });

  it.each([
    ['/dashboard/drive1/settings/environments', 'a drive\'s whole environment list has no Imago page yet'],
    ['/dashboard/drive1/settings/general/extra', 'too deep'],
    ['/dashboard/drive1/page1/extra', 'too deep for a page'],
    ['/dashboard/drive1/pages', 'pages without a page'],
    ['/dashboard/drive1/members/user1/extra', 'too deep for members'],
    ['/dashboard/drive1/calendar/extra', 'too deep for a tool'],
    ['/dashboard/drive1/channels/extra', 'too deep for drive channels'],
    ['/dashboard/tasks/extra', 'too deep for an account section'],
    ['/dashboard/dms/conv1/extra', 'too deep for a DM'],
    ['/dashboard/channels/page1/extra', 'too deep for a channel'],
    ['/dashboard//page1', 'an empty segment'],
    ['/dashboard/../etc', 'a dot segment'],
    ['/dashboardx', 'not under /dashboard'],
    ['/settings', 'not under /dashboard'],
    ['/imago/drive1', 'already Imago'],
    ['/', 'the root'],
  ])('given %s, should return null (%s)', (classic) => {
    expect(imagoPathForClassic(classic)).toBeNull();
  });

  it('given a link to one computer (settings/environments?env=), should open Imago\'s local environments (IMX-2.1)', () => {
    expect(imagoPathForClassic('/dashboard/drive1/settings/environments', '?env=env1')).toBe('/imago/account/local-envs?env=env1');
  });

  it('given an empty env, should stay on classic\'s drive environments', () => {
    expect(imagoPathForClassic('/dashboard/drive1/settings/environments', '?env=')).toBeNull();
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
    ['/dashboard', '?c=conv1&messageId=m1'],
    ['/dashboard/drive1/page1', '?c=conv1'],
  ])('given a Global Assistant conversation (%s%s), should stay on classic', (path, search) => {
    expect(imagoPathForClassic(path, search)).toBeNull();
  });

  it.each([
    ['/dashboard/drive1/agents', '?workspace=w1&c=conv1&agent=a1', '/imago/drive1/agents?workspace=w1&c=conv1&agent=a1'],
    ['/dashboard/agents', '?c=conv1', '/imago/account/agents?c=conv1'],
  ])('given an Agents console conversation (%s%s), should keep it in Imago', (path, search, imago) => {
    expect(imagoPathForClassic(path, search)).toBe(imago);
  });

  it.each([
    ['?desktopExchange=code1', 'a desktop magic-link exchange'],
    ['?reauthenticate=1', 'an emailed step-up'],
  ])('given %s (%s), should stay on classic, which alone acts on it', (search) => {
    expect(imagoPathForClassic('/dashboard', search)).toBeNull();
    expect(imagoPathForClassic('/dashboard/drive1/page1', search)).toBeNull();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'given /dashboard/%s, should treat it as a drive id, never an inherited key',
    (key) => {
      expect(imagoPathForClassic(`/dashboard/${key}`)).toBe(`/imago/${key}`);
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

// IMX-1.7: emails keep linking classic paths, so a click passes web's middleware (which honours a
// Classic choice and keeps the query through sign-in) and is forwarded to Imago. Every shape the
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
