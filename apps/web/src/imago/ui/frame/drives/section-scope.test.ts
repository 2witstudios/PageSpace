import { describe, expect, test } from 'vitest';
import { stageFor } from '../stage/stage';
import { sectionPath, imagoPathOf, newTab, opensTab, rewindTab, visitInTab } from '../tabs/tabs-model';
import { addressWithSearch, carryScope, scopeDriveOf, withAllDrives, withDmScope } from './section-scope';

describe('URL browsing scope', () => {
  test.each(['/alpha/messages/channel-a', '/beta/messages/channel-b', '/beta/files/report', '/beta/tasks/assigned-task'])(
    'keeps All drives on %s while retaining the owning drive and page',
    (path) => {
      const href = withAllDrives(path, true);
      const stage = stageFor(href);
      expect(scopeDriveOf(stage)).toBeNull();
      expect(stage.driveId).toBe(path.split('/')[1]);
      expect(stage.object).toEqual({ kind: 'page', pageId: path.split('/').at(-1) });
      expect(sectionPath(stage, 'home')).toBe(`/home/${stage.section}?scope=all`);
      expect(opensTab(href)).toBe(true);
      expect(imagoPathOf(`https://example.com/d${href}`, 'https://example.com')).toBe(href);
    },
  );

  test('a tab never saves why an invite failed, so its Back does not return to the message', () => {
    expect(addressWithSearch('/home', 'scope=all&inviteError=TOKEN_EXPIRED')).toBe('/home?scope=all');
  });

  test('adding the choice leaves the rest of the address alone, Close page’s marker included', () => {
    expect(carryScope('/home/files?scope=all&_imagoClose=1-2', null)).toBe('/home/files?scope=all&_imagoClose=1-2');
    expect(carryScope('/beta/files?_imagoClose=1-2#top', 'alpha')).toBe('/beta/files?_imagoClose=1-2&scope=drive%3Aalpha#top');
  });

  test('Back restores the full scoped address, including when the same object had a drive-scoped visit', () => {
    const canonical = '/alpha/messages/channel-a';
    const aggregate = withAllDrives(canonical, true);
    const tab = visitInTab(visitInTab(newTab('tab', canonical), aggregate), '/beta/messages/channel-b?scope=all');
    const previous = rewindTab(tab, aggregate, 'back');
    expect(previous?.path).toBe(aggregate);
    expect(scopeDriveOf(stageFor(previous?.path ?? '/'))).toBeNull();
    expect(previous?.back).toEqual([canonical]);
  });

  test('a DM can carry a selected sidebar drive while keeping its user-level object route', () => {
    const stage = stageFor(withDmScope('/dm/conversation', 'home'));
    expect(scopeDriveOf(stage)).toBe('home');
    expect(stage.driveId).toBeNull();
    expect(stage.object).toEqual({ kind: 'conversation', conversationId: 'conversation' });
    expect(sectionPath(stage, 'home')).toBe('/home/messages');
    expect(scopeDriveOf(stageFor('/beta/messages?scope=drive%3Ahome'))).toBe('home');
  });

  test('closing something goes back to the choice, and a one-drive place to the drive it shows', () => {
    const closed = (path: string) => sectionPath(stageFor(path), 'home');
    expect(closed('/beta/files/plan?scope=drive%3Aalpha')).toBe('/alpha/files');
    expect(closed('/beta/settings/general?scope=all')).toBe('/beta/settings?scope=all');
    expect(closed('/beta/members/all?scope=drive%3Aalpha')).toBe('/beta/members?scope=drive%3Aalpha');
    expect(closed('/account/billing?scope=drive%3Aalpha')).toBe('/account?scope=drive%3Aalpha');
  });

  test('canonical drive links and explicit drive rows open that drive, including Home', () => {
    expect(scopeDriveOf(stageFor('/home/messages/personal-channel'))).toBe('home');
    expect(scopeDriveOf(stageFor('/beta/messages'))).toBe('beta');
    expect(scopeDriveOf(stageFor('/dm/conversation'))).toBeNull();
  });
});
