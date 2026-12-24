import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { imagoPathAt, movedAddress } from '@pagespace/lib/imago/imago-routes';

/**
 * Every page classic had under /dashboard and /settings when it was deleted (IMX-4.3). Links and
 * bookmarks to them last for good, so this list does too: do not shorten it.
 */
const CLASSIC_PAGES = [
  '/dashboard',
  '/dashboard/[driveId]',
  '/dashboard/[driveId]/[pageId]',
  '/dashboard/[driveId]/activity',
  '/dashboard/[driveId]/agents',
  '/dashboard/[driveId]/calendar',
  '/dashboard/[driveId]/channels',
  '/dashboard/[driveId]/files/[[...path]]',
  '/dashboard/[driveId]/members',
  '/dashboard/[driveId]/members/[userId]',
  '/dashboard/[driveId]/members/invite',
  '/dashboard/[driveId]/settings',
  '/dashboard/[driveId]/settings/backups',
  '/dashboard/[driveId]/settings/commands',
  '/dashboard/[driveId]/settings/context',
  '/dashboard/[driveId]/settings/danger',
  '/dashboard/[driveId]/settings/domains',
  '/dashboard/[driveId]/settings/environments',
  '/dashboard/[driveId]/settings/general',
  '/dashboard/[driveId]/settings/integrations',
  '/dashboard/[driveId]/settings/roles',
  '/dashboard/[driveId]/settings/wallet',
  '/dashboard/[driveId]/tasks',
  '/dashboard/[driveId]/trash',
  '/dashboard/[driveId]/workflows',
  '/dashboard/activity',
  '/dashboard/agents',
  '/dashboard/calendar',
  '/dashboard/channels',
  '/dashboard/channels/[pageId]',
  '/dashboard/connections',
  '/dashboard/dms',
  '/dashboard/dms/[conversationId]',
  '/dashboard/dms/new',
  '/dashboard/drives',
  '/dashboard/storage',
  '/dashboard/tasks',
  '/dashboard/trash',
  '/settings',
  '/settings/account',
  '/settings/agent-accounts',
  '/settings/agents',
  '/settings/ai',
  '/settings/backups',
  '/settings/backups/[backupId]/snapshot',
  '/settings/billing',
  '/settings/commands',
  '/settings/display',
  '/settings/hotkeys',
  '/settings/integrations',
  '/settings/integrations/google-calendar',
  '/settings/legal/oss-licenses',
  '/settings/local-envs',
  '/settings/local-envs/connect',
  '/settings/local-envs/connect/[code]',
  '/settings/local-mcp',
  '/settings/mcp',
  '/settings/notifications',
  '/settings/personalization',
  '/settings/plan',
  '/settings/privacy',
  '/settings/usage',
  '/settings/usage/wallets',
] as const;

// Imago's inventory is read from disk.
describe('every address classic had opens an Imago screen', () => {
  const app = path.resolve(__dirname, '../../../app');
  const pagesUnder = (root: string): string[][] =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => path.dirname(file).split(path.sep).filter((part) => part !== '.' && !/^\(.*\)$/.test(part)));

  // `[[...path]]` also matches nothing; `[id]` matches any one segment. The catch-all at the root is
  // a 404 page, not a screen.
  const imagoScreens = pagesUnder(path.join(app, '(imago)'))
    .filter((parts) => parts[0] !== '[[...missing]]')
    .map((parts) => new RegExp(`^/${parts.join('/').replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '(/.+)?').replace(/\[[^\]]+\]/g, '[^/]+')}$`));

  it('should find the screens', () => {
    expect(imagoScreens.length).toBeGreaterThan(60);
  });

  it.each(CLASSIC_PAGES)('given %s, should open a screen that exists', (page) => {
    const url = page.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '').replace(/\[([^\]]+)\]/g, '$1');
    const address = movedAddress(url, '');
    expect(address).not.toBeNull();
    const { pathname } = new URL(address ?? '', 'https://pagespace.ai');
    expect(imagoPathAt(pathname)).not.toBeNull();
    expect(imagoScreens.some((screen) => screen.test(pathname))).toBe(true);
  });
});
