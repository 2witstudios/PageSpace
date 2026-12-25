import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { stageFor } from '../../frame/stage/stage';
import { imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { contextRefFor } from './context-ref';

/** The ref for a browser URL, read the way the shell reads it (usePathname gives Imago's own path). */
const refAt = (url: string) => {
  const { pathname, search } = new URL(url, 'https://pagespace.ai');
  return contextRefFor(stageFor(`${imagoPathAt(pathname) ?? '/'}${search}`));
};

describe('contextRefFor()', () => {
  test('a page in a drive', () => {
    assert({
      given: 'the imago URL /d/[driveId]/files/[pageId]',
      should: 'name the page and its drive',
      actual: refAt('/d/d1/files/p1?scope=all'),
      expected: { routeType: 'page', pageId: 'p1', driveId: 'd1' },
    });
  });

  test('a task list', () => {
    assert({
      given: 'a task list open in the Tasks section',
      should: 'name the task list page and its drive',
      actual: refAt('/d/d1/tasks/t1'),
      expected: { routeType: 'page', pageId: 't1', driveId: 'd1' },
    });
  });

  test('a channel', () => {
    assert({
      given: 'a channel open in the Messages section',
      should: 'name the channel page, as classic does',
      actual: refAt('/d/d1/messages/ch1?scope=all'),
      expected: { routeType: 'channel', pageId: 'ch1' },
    });
  });

  test('drive chat', () => {
    assert({
      given: 'the drive chat, a drive section list and drive settings',
      should: 'name the drive',
      actual: [refAt('/d/d1'), refAt('/d/d1/files'), refAt('/d/d1/settings')],
      expected: [
        { routeType: 'drive', driveId: 'd1' },
        { routeType: 'drive', driveId: 'd1' },
        { routeType: 'drive', driveId: 'd1' },
      ],
    });
  });

  test('a place that shows one drive', () => {
    assert({
      given: 'a drive’s settings, members, workflows and trash with another choice in the app: All drives, or another drive',
      should: 'name the drive on the screen',
      actual: [refAt('/d/beta/settings?scope=all'), refAt('/d/beta/members?scope=drive:alpha'), refAt('/d/beta/workflows?scope=all'), refAt('/d/beta/trash?scope=drive:alpha')],
      expected: [
        { routeType: 'drive', driveId: 'beta' },
        { routeType: 'drive', driveId: 'beta' },
        { routeType: 'drive', driveId: 'beta' },
        { routeType: 'drive', driveId: 'beta' },
      ],
    });
  });

  test('a direct message', () => {
    assert({
      given: 'a DM open at /dm/[id]',
      should: 'name the DM conversation',
      actual: refAt('/dm/dm1'),
      expected: { routeType: 'dm', dmConversationId: 'dm1' },
    });
  });

  test('no drive', () => {
    assert({
      given: 'the root, the account page and the DM list',
      should: 'claim no location',
      actual: [refAt('/d'), refAt('/account'), refAt('/dm')],
      expected: [{ routeType: 'other' }, { routeType: 'other' }, { routeType: 'other' }],
    });
  });

  test('All drives', () => {
    assert({
      given: 'the aggregate Chat, Messages and Calendar addresses',
      should: 'claim no drive, so the server answers across every drive',
      actual: [refAt('/d/home1?scope=all'), refAt('/d/home1/messages?scope=all'), refAt('/d/home1/calendar?scope=all')],
      expected: [{ routeType: 'other' }, { routeType: 'other' }, { routeType: 'other' }],
    });
  });

  test('Home’s own pages and settings', () => {
    assert({
      given: 'a page open in Home, Home’s Files, Home’s Tasks (never switched) and Home’s settings',
      should: 'name the page or the Home drive',
      actual: [refAt('/d/home1/files/p1'), refAt('/d/home1/files'), refAt('/d/home1/tasks'), refAt('/d/home1/settings')],
      expected: [
        { routeType: 'page', pageId: 'p1', driveId: 'home1' },
        { routeType: 'drive', driveId: 'home1' },
        { routeType: 'drive', driveId: 'home1' },
        { routeType: 'drive', driveId: 'home1' },
      ],
    });
  });
});
