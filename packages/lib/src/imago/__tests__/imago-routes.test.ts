import { describe, it, expect } from 'vitest';
import { IMAGO_FIXED_ROUTES, imagoAddress, imagoPathAt, movedAddress } from '../imago-routes';
import { agentMessagePath } from '../../notifications/agent-message-path';

describe('movedAddress', () => {
  it.each([
    // Classic home
    ['/dashboard', '/d'],
    ['/dashboard/', '/d'],
    // Cross-drive sections → Imago's account area
    ['/dashboard/channels', '/account/messages'],
    ['/dashboard/tasks', '/account/tasks'],
    ['/dashboard/calendar', '/account/calendar'],
    ['/dashboard/activity', '/account/activity'],
    ['/dashboard/trash', '/account/trash'],
    ['/dashboard/agents', '/account/agents'],
    ['/dashboard/connections', '/account/connections'],
    ['/dashboard/storage', '/account/storage'],
    ['/dashboard/drives', '/account/drives'],
    // Channels and DMs
    ['/dashboard/channels/page1', '/p/page1'],
    ['/dashboard/dms', '/dm'],
    ['/dashboard/dms/new', '/dm/new'],
    ['/dashboard/dms/conv1', '/dm/conv1'],
    // A drive and its pages
    ['/dashboard/drive1', '/d/drive1'],
    ['/dashboard/drive1/page1', '/d/drive1/files/page1'],
    ['/dashboard/drive1/pages/page1', '/d/drive1/files/page1'],
    ['/dashboard/drive1/files', '/d/drive1/files'],
    ['/dashboard/drive1/files/folder1', '/d/drive1/files/folder1'],
    ['/dashboard/drive1/files/folder1/ignored', '/d/drive1/files/folder1'],
    // A drive's tools
    ['/dashboard/drive1/channels', '/d/drive1/messages'],
    ['/dashboard/drive1/channels/page1', '/d/drive1/messages/page1'],
    ['/dashboard/drive1/tasks', '/d/drive1/tasks'],
    ['/dashboard/drive1/tasks/page1', '/d/drive1/tasks/page1'],
    ['/dashboard/drive1/tasks/view/today', '/d/drive1/tasks/view/today'],
    ['/dashboard/drive1/tasks/page1/ignored', '/d/drive1/tasks/page1'],
    ['/dashboard/drive1/files/browse/folder1/folder2', '/d/drive1/files/browse/folder1/folder2'],
    ['/dashboard/drive1/agents', '/d/drive1/agents'],
    ['/dashboard/drive1/calendar', '/d/drive1/calendar/view'],
    ['/dashboard/drive1/workflows', '/d/drive1/workflows/view'],
    ['/dashboard/drive1/activity', '/d/drive1/activity/view'],
    ['/dashboard/drive1/trash', '/d/drive1/trash/view'],
    ['/dashboard/drive1/members', '/d/drive1/members/all'],
    ['/dashboard/drive1/members/invite', '/d/drive1/members/invite'],
    ['/dashboard/drive1/members/user1', '/d/drive1/members/user1'],
    // Drive settings
    ['/dashboard/drive1/settings', '/d/drive1/settings'],
    ['/dashboard/drive1/settings/general', '/d/drive1/settings/general'],
    ['/dashboard/drive1/settings/backups', '/d/drive1/settings/backups'],
    ['/dashboard/drive1/settings/commands', '/d/drive1/settings/commands'],
    ['/dashboard/drive1/settings/context', '/d/drive1/settings/context'],
    ['/dashboard/drive1/settings/danger', '/d/drive1/settings/danger'],
    ['/dashboard/drive1/settings/domains', '/d/drive1/settings/domains'],
    ['/dashboard/drive1/settings/integrations', '/d/drive1/settings/integrations'],
    ['/dashboard/drive1/settings/roles', '/d/drive1/settings/roles'],
    ['/dashboard/drive1/settings/wallet', '/d/drive1/settings/wallet'],
    ['/dashboard/drive1/settings/environments', '/d/drive1/settings/environments'],
    // Account settings
    ['/settings', '/account'],
    ['/settings/', '/account'],
    ['/settings/account', '/account/profile'],
    ['/settings/agent-accounts', '/account/agent-accounts'],
    ['/settings/agents', '/account/claimed-agents'],
    ['/settings/ai', '/account/ai'],
    ['/settings/backups', '/account/backups'],
    ['/settings/backups/backup1/snapshot', '/account/backups/backup1/snapshot'],
    ['/settings/billing', '/account/billing'],
    ['/settings/commands', '/account/commands'],
    ['/settings/display', '/account/display'],
    ['/settings/hotkeys', '/account/hotkeys'],
    ['/settings/integrations', '/account/integrations'],
    ['/settings/integrations/google-calendar', '/account/integrations/google-calendar'],
    ['/settings/legal/oss-licenses', '/account/legal/oss-licenses'],
    ['/settings/local-envs', '/account/local-envs'],
    ['/settings/local-envs/connect', '/account/local-envs/connect'],
    ['/settings/local-envs/connect/code1', '/account/local-envs/connect/code1'],
    ['/settings/local-mcp', '/account/local-mcp'],
    ['/settings/mcp', '/account/mcp'],
    ['/settings/notifications', '/account/notifications'],
    ['/settings/personalization', '/account/personalization'],
    ['/settings/plan', '/account/plan'],
    ['/settings/privacy', '/account/privacy'],
    ['/settings/usage', '/account/usage'],
    ['/settings/usage/wallets', '/account/wallets'],
    // The names messages had before /dashboard/dms
    ['/dashboard/inbox', '/dm'],
    ['/dashboard/inbox/new', '/dm/new'],
    ['/dashboard/inbox/dm/conv1', '/dm/conv1'],
    ['/dashboard/inbox/channel/page1', '/p/page1'],
    ['/dashboard/messages/conv1', '/dm/conv1'],
    ['/dashboard/drive1/inbox', '/d/drive1/messages'],
    // Imago before it moved to the root
    ['/imago', '/d'],
    ['/imago/', '/d'],
    ['/imago/drive1', '/d/drive1'],
    ['/imago/drive1/files/page1', '/d/drive1/files/page1'],
    ['/imago/drive1/files/page1/view', '/d/drive1/files/page1/view'],
    ['/imago/account', '/account'],
    ['/imago/account/billing', '/account/billing'],
    ['/imago/c/conv1', '/c/conv1'],
    ['/imago/dm/new', '/dm/new'],
    ['/imago/notifications', '/notifications'],
    ['/imago/p/page1', '/p/page1'],
    ['/imago/orgs/org1/settings', '/orgs/org1/settings'],
    // An old address with no page of its own, still in one step
    ['/imago/orgs', '/account/organizations'],
    ['/imago/orgs/org1', '/orgs/org1/settings'],
  ])('given %s, should map to %s', (classic, imago) => {
    expect(movedAddress(classic)).toBe(imago);
  });

  // Nothing stays on classic (IMX-4.5): a path with no screen of its own opens its nearest parent.
  it.each([
    ['/dashboard/drive1/settings/general/extra', '/d/drive1/settings/general'],
    ['/dashboard/drive1/settings/unknown', '/d/drive1/settings'],
    ['/dashboard/drive1/page1/extra', '/d/drive1/files/page1'],
    ['/dashboard/drive1/pages', '/d/drive1'],
    ['/dashboard/drive1/members/user1/extra', '/d/drive1/members/user1'],
    ['/dashboard/drive1/calendar/extra', '/d/drive1/calendar/view'],
    ['/dashboard/drive1/channels/page1/extra', '/d/drive1/messages/page1'],
    ['/dashboard/tasks/extra', '/account/tasks'],
    ['/dashboard/dms/conv1/extra', '/dm/conv1'],
    ['/dashboard/channels/page1/extra', '/p/page1'],
    ['/dashboard//page1', '/d'],
    ['/dashboard/../etc', '/d'],
    ['/settings/unknown', '/account'],
    ['/settings/../etc', '/account'],
    ['/settings/backups/backup1', '/account/backups'],
    ['/settings/legal', '/account/legal'],
    ['/orgs', '/account/organizations'],
    ['/orgs/org1', '/orgs/org1/settings'],
    ['/orgs/org1/settings/unknown', '/orgs/org1/settings'],
  ])('given %s, which has no screen of its own, should open %s', (classic, imago) => {
    expect(movedAddress(classic)).toBe(imago);
  });

  it.each([
    ['/dashboard/drive1/file1/view', 'a file\'s bytes, not a page'],
    ['/dashboardx', 'not classic'],
    ['/settingsx', 'not classic'],
    ['/imagoes', 'not Imago'],
    ['/account', 'where it belongs'],
    ['/account/profile', 'where it belongs'],
    ['/notifications', 'where it belongs'],
    ['/orgs/org1/drives', 'where it belongs'],
    ['/orgs/org1/settings', 'where it belongs'],
    ['/orgs/org1/settings/billing', 'where it belongs'],
    ['/d', 'where it belongs'],
    ['/d/drive1/files', 'where it belongs'],
    ['/p/page1', 'where it belongs'],
    ['/auth/signin', 'an edge page'],
    ['/', 'the root'],
  ])('given %s (%s), should return null', (classic) => {
    expect(movedAddress(classic)).toBeNull();
  });

  it.each([
    ['/dashboard/tasks', '?driveId=drive1', '/d/drive1/tasks'],
    ['/dashboard/tasks', '?driveId=drive1&priority=high', '/d/drive1/tasks?priority=high'],
    ['/dashboard/channels', '?driveId=drive1&c=conv1', '/d/drive1/messages'],
    ['/dashboard/tasks', '?driveId=..%2Fadmin', '/account/tasks?driveId=..%2Fadmin'],
    ['/dashboard/tasks', '?priority=high', '/account/tasks?priority=high'],
    ['/dashboard/calendar', '?driveId=drive1', '/account/calendar?driveId=drive1'],
  ])('given %s%s, an old bookmark of one drive\'s section or not, should open %s', (path, search, imago) => {
    expect(movedAddress(path, search)).toBe(imago);
  });

  it('given the create-organization link, should open Imago\'s organizations', () => {
    expect(movedAddress('/settings', '?createOrg=1')).toBe('/account/organizations?createOrg=1');
  });

  it('given a link to one computer (settings/environments?env=), should open Imago\'s local environments (IMX-2.1)', () => {
    expect(movedAddress('/dashboard/drive1/settings/environments', '?env=env1')).toBe('/account/local-envs?env=env1');
  });

  it('given an empty env, should open the drive\'s environments', () => {
    expect(movedAddress('/dashboard/drive1/settings/environments', '?env=')).toBe('/d/drive1/settings/environments?env=');
  });

  it('given a query string, should keep it', () => {
    expect(movedAddress('/dashboard/drive1/page1', '?conversationId=c1&messageId=m1')).toBe(
      '/d/drive1/files/page1?conversationId=c1&messageId=m1',
    );
  });

  it('given a query string without its leading ?, should keep it', () => {
    expect(movedAddress('/dashboard', 'welcome=true')).toBe('/d?welcome=true');
  });

  it.each([
    ['/dashboard', '?c=conv1', '/c/conv1'],
    ['/dashboard/', '?c=conv1&agent=a1', '/c/conv1'],
    ['/dashboard', '?c=conv1&messageId=m1', '/c/conv1?messageId=m1'],
    ['/dashboard/drive1', '?c=conv1&messageId=m1&auth=success', '/c/conv1?drive=drive1&messageId=m1&auth=success'],
    ['/dashboard', '?c=conv1&messageId=a%26b', '/c/conv1'],
    ['/dashboard/drive1', '?c=conv1&welcome=true', '/c/conv1?drive=drive1'],
    ['/dashboard/drive1', '?c=conv1&auth=success', '/c/conv1?drive=drive1&auth=success'],
    ['/dashboard', '?c=conv1&auth=success', '/c/conv1?auth=success'],
  ])('given a conversation on home or a drive (%s%s), should open it at %s (IMX-4.6)', (path, search, imago) => {
    expect(movedAddress(path, search)).toBe(imago);
  });

  it.each([
    ['/dashboard', '?c=', '/d'],
    ['/dashboard', '?c=..', '/d'],
    ['/dashboard', '?c=%2F%2Fevil.example', '/d'],
    ['/dashboard/drive1', '?c=a%2Fb&welcome=true', '/d/drive1?welcome=true'],
    ['/dashboard/drive1/page1', '?c=conv1', '/d/drive1/files/page1'],
    ['/dashboard/tasks', '?c=conv1&messageId=m1', '/account/tasks'],
    ['/dashboard/dms', '?c=conv1', '/dm'],
  ])('given no conversation to open there (%s%s), should open %s without it', (path, search, imago) => {
    expect(movedAddress(path, search)).toBe(imago);
  });

  it.each([
    ['/dashboard/drive1/agents', '?workspace=w1&c=conv1&agent=a1', '/d/drive1/agents?workspace=w1&c=conv1&agent=a1'],
    ['/dashboard/agents', '?c=conv1', '/account/agents?c=conv1'],
  ])('given an Agents console conversation (%s%s), should keep it in Imago', (path, search, imago) => {
    expect(movedAddress(path, search)).toBe(imago);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'given /dashboard/%s, should treat it as a drive id, never an inherited key',
    (key) => {
      expect(movedAddress(`/dashboard/${key}`)).toBe(`/d/${key}`);
      expect(movedAddress(`/settings/${key}`)).toBe('/account');
    },
  );

  it('given an encoded segment, should pass it through unchanged', () => {
    expect(movedAddress('/dashboard/drive%201/page1')).toBe('/d/drive%201/files/page1');
  });
});

describe('movedAddress never answers with an address that moves again, or another origin', () => {
  it.each([
    '/imago//evil.example', '/imago///evil.example/x', '/imago/account//evil.example', '/imago/%2F%2Fevil.example',
    '/imago/./..//evil.example', '/imago/imago/drive1', '/imago/dashboard/drive1/page1', '/imago/settings/plan',
    '/dashboard//evil.example', '/settings//evil.example', '/orgs//evil.example', '/orgs/org1//evil.example',
    '/dashboard/orgs', '/dashboard/account', '/dashboard/d',
  ])('%s', (address) => {
    const moved = movedAddress(address, '?next=//evil.example');
    expect(moved).toMatch(new RegExp(`^/(d|${IMAGO_FIXED_ROUTES.join('|')})(?=[/?]|$)`));
    const [path, query] = (moved ?? '').split(/\?(.*)/s);
    expect(path).not.toContain('//');
    expect(movedAddress(path, query)).toBeNull();
  });

  it('given an old section with its drive in the query, should land once', () => {
    expect(movedAddress('/dashboard/tasks', '?driveId=drive1&next=//evil.example')).toBe('/d/drive1/tasks?next=%2F%2Fevil.example');
    expect(movedAddress('/d/drive1/tasks', '?next=%2F%2Fevil.example')).toBeNull();
  });
});

describe('imagoAddress and imagoPathAt', () => {
  const PAIRS: [path: string, address: string][] = [
    ['/', '/d'],
    ['/drive1', '/d/drive1'],
    ['/drive1/files/page1', '/d/drive1/files/page1'],
    ['/drive1/settings/members', '/d/drive1/settings/members'],
    ['/caf%C3%A9%20%2F/files/a%3Fb%23c', '/d/caf%C3%A9%20%2F/files/a%3Fb%23c'],
    // A drive may be named like the prefix, or start like a fixed area.
    ['/d', '/d/d'],
    ['/d/files', '/d/d/files'],
    ['/accounts', '/d/accounts'],
    ['/pages1', '/d/pages1'],
    ['/dashboard', '/d/dashboard'],
    ...IMAGO_FIXED_ROUTES.flatMap((name): [string, string][] => [[`/${name}`, `/${name}`], [`/${name}/x1/y%202`, `/${name}/x1/y%202`]]),
  ];

  it.each(PAIRS)('%s is at %s, and back', (path, address) => {
    expect(imagoAddress(path)).toBe(address);
    expect(imagoPathAt(address)).toBe(path);
  });

  it.each(PAIRS)('%s keeps its query and hash, and comes back', (path, address) => {
    const suffix = '?c=1&next=/d/x%2Fy#h/1?z';
    const url = new URL(imagoAddress(`${path}${suffix}`), 'https://pagespace.test');
    expect(url.href).toBe(`https://pagespace.test${address}${suffix}`);
    expect(`${imagoPathAt(url.pathname)}${url.search}${url.hash}`).toBe(`${path}${suffix}`);
  });

  it.each([['/?x=1', '/d?x=1'], ['/#top', '/d#top'], ['/account?x=/y', '/account?x=/y'], ['/dm#new', '/dm#new']])(
    '%s is at %s',
    (path, address) => {
      expect(imagoAddress(path)).toBe(address);
    },
  );

  it.each(['https://example.com/a', '//example.com/a', 'mailto:a@b.test', '?tab=code', '#top', ''])(
    'given %s, which is no path of Imago\'s, should leave it as written',
    (href) => {
      expect(imagoAddress(href)).toBe(href);
    },
  );

  it.each([
    '', '/', '/dx', '/dashboard', '/imago', '/auth/signin', '/s/token1', '/api/drives', '/d//evil.example', '/accounts', '/pages',
    ...IMAGO_FIXED_ROUTES.flatMap((name) => [`/d/${name}`, `/d/${name}/x`]),
  ])('given %s, which is not an address of Imago\'s, should answer null', (pathname) => {
    expect(imagoPathAt(pathname)).toBeNull();
  });

  it('given /d with a trailing slash, should be home', () => {
    expect(imagoPathAt('/d/')).toBe('/');
  });
});

// Emails already sent link classic addresses for good, so each shape they hold must still open.
describe('the links in emails already sent', () => {
  it.each([
    ['/dashboard/drive1', '', '/d/drive1'],
    ['/dashboard/drive1/page1', '', '/d/drive1/files/page1'],
    ['/dashboard/dms/conv1', '', '/dm/conv1'],
    ['/dashboard/connections', '', '/account/connections'],
    ['/dashboard/connections', '?tab=pending', '/account/connections?tab=pending'],
  ])('given %s%s, should reach %s', (path, search, imago) => {
    expect(movedAddress(path, search)).toBe(imago);
  });

  it('given an old agent message, should reach the agent page with the conversation', () => {
    expect(movedAddress('/dashboard/drive1/agent1', '?conversationId=conv1&messageId=m1')).toBe('/d/drive1/files/agent1?conversationId=conv1&messageId=m1');
  });

  it('given a new agent message, should link an address that needs no redirect', () => {
    const [path, query] = agentMessagePath({ agentPageId: 'agent1', conversationId: 'conv1', messageId: 'm1' }).split('?');
    expect([path, query]).toEqual(['/p/agent1', 'conversationId=conv1&messageId=m1']);
    expect(movedAddress(path, `?${query}`)).toBeNull();
    expect(imagoPathAt(path)).toBe('/p/agent1');
  });
});
