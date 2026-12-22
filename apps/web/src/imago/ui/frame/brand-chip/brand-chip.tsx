'use client';

import { usePathname } from '@/imago/retained-adapters/navigation';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import type { DriveSummary } from '../drives/drives';
import { useDriveSwitcher } from '../drives/use-drive-switcher';
import { renderBrandChip } from './brand-chip.render';
import { useObjectMenu } from '../../components/object-menu/use-object-menu';
import { DriveObjectMenu } from '../drives/drive-menu';
import { MenuAnchor } from '../../components/object-menu/menu-anchor';

export type BrandChipProps = {
  /** The drive the rail links into: the URL's, or Home on the driveless stages. */
  readonly currentId: string | null;
  readonly drives: readonly DriveSummary[] | null;
};

/**
 * The spine's drive tile. It opens apps/web's DriveSwitcherDialog (search,
 * Favorites, Recent, All drives, Create drive, per-row star) from the retained
 * tree, which the app-wide RetainedProvider already surrounds; picking a drive
 * navigates through the retained navigation adapter to the imago drive route.
 * The dialog mounts on the first opening, so a shell that never opens it pays
 * for none of its stores. Right-click, long-press, Shift+F10 or the menu key on the tile open the
 * open drive's menu instead (IMX-6.2).
 */
export function BrandChip({ currentId, drives }: BrandChipProps) {
  const pathname = usePathname();
  const { orgById } = useMyOrganizations();
  const orgId = /^\/orgs\/([^/]+)(?:\/|$)/.exec(pathname ?? '')?.[1];
  const organization = orgId ? orgById(orgId) : null;
  const driveOrgId = drives?.find((drive) => drive.id === currentId)?.orgId ?? null;
  const switcher = useDriveSwitcher();
  const menu = useObjectMenu();
  // On an org's own pages the tile is the org's, which has no drive menu.
  const drive = organization ? undefined : drives?.find((entry) => entry.id === currentId);
  return renderBrandChip({
    currentId,
    drives,
    organization,
    orgAvatarUrl: orgById(driveOrgId)?.avatarUrl ?? null,
    open: switcher.open,
    onToggle: switcher.toggle,
    switcher: switcher.dialog,
    ...(drive === undefined
      ? {}
      : {
          gestures: menu.gestures,
          menu: (
            <DriveObjectMenu
              drive={drive}
              openHref={`/${encodeURIComponent(drive.id)}`}
              open={menu.open}
              onOpenChange={menu.setOpen}
              trigger={<MenuAnchor />}
            />
          ),
        }),
  });
}
