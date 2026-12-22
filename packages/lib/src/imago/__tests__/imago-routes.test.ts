import { describe, it, expect } from 'vitest';
import { imagoPathForClassic, isImagoServed, signedInLinkPath } from '../imago-routes';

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
    ['/dashboard/drive1/settings/environments', 'no Imago environments page yet'],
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

  it('given a query string, should keep it', () => {
    expect(imagoPathForClassic('/dashboard/drive1/page1', '?conversationId=c1&messageId=m1')).toBe(
      '/imago/drive1/files/page1?conversationId=c1&messageId=m1',
    );
  });

  it('given a query string without its leading ?, should keep it', () => {
    expect(imagoPathForClassic('/dashboard', 'welcome=true')).toBe('/imago?welcome=true');
  });

  it('given a Global Assistant conversation (?c=), should stay on classic', () => {
    expect(imagoPathForClassic('/dashboard', '?c=conv1&messageId=m1')).toBeNull();
  });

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

describe('signedInLinkPath', () => {
  const on = { IMAGO_ENABLED: 'true' };
  const off = { IMAGO_ENABLED: undefined };

  it('given Imago served and a mappable path, should return the Imago path with its query', () => {
    expect(signedInLinkPath('/dashboard/connections?tab=pending', on)).toBe('/imago/account/connections?tab=pending');
  });

  it('given Imago not served, should return the classic path unchanged', () => {
    expect(signedInLinkPath('/dashboard/connections?tab=pending', off)).toBe('/dashboard/connections?tab=pending');
  });

  it('given Imago served but no equivalent, should return the classic path unchanged', () => {
    expect(signedInLinkPath('/dashboard/drive1/settings/environments?env=e1', on)).toBe(
      '/dashboard/drive1/settings/environments?env=e1',
    );
  });
});
