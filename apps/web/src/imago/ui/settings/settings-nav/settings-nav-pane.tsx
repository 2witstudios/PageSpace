'use client';

import Link from '@/imago/routing/link';
import { usePathname } from '@/imago/routing/navigation';
import type { ReactNode } from 'react';
import { isOnPrem } from '@/lib/deployment-mode';
import { useBillingVisibility, type BillingChannel } from '@/imago/retained/hooks/useBillingVisibility';
import { isNativeApp } from '@/lib/capacitor-bridge';
import { useDriveStore } from '@/hooks/useDrive';
import { useMyOrganizations } from '@/hooks/useMyOrganizations';
import { useAuth } from '@/imago/retained/hooks/useAuth';
import { useOrgRealtime } from '@/imago/retained/hooks/useOrgs';
import { ListPane } from '../../frame/list-pane/list-pane';
import { accountNav, activeNavHref, driveSettingsNav, externalLinkProps, type NavContext, type NavItem } from './settings-nav';
import { useCanClaimAgents } from './use-can-claim-agents';
import { navGroupLabelClass, navRowClass } from './settings-nav-class';

const isDesktop = (): boolean =>
  typeof window !== 'undefined' && (window as { electron?: { isDesktop?: boolean } }).electron?.isDesktop === true;

/**
 * The build's and the viewer's gates, as classic's settings index reads them. The billing channel
 * comes from useBillingVisibility (it already folds in isBillingEnabled); 'none' until it is known.
 */
export const navContext = (billingChannel: BillingChannel = 'none'): NavContext => ({
  isDesktop: isDesktop(),
  billingChannel,
  isNative: isNativeApp(),
  onPrem: isOnPrem(),
  hasOrganizations: false,
  canClaimAgents: false,
  isPlatformAdmin: false,
});

/** Membership-based account visibility shares the org realtime cache with the retained surfaces. */
export function useAccountNav() {
  const { organizations } = useMyOrganizations();
  const { channel } = useBillingVisibility();
  const canClaimAgents = useCanClaimAgents();
  const { user } = useAuth();
  useOrgRealtime();
  return accountNav({ ...navContext(channel), hasOrganizations: organizations.length > 0, canClaimAgents, isPlatformAdmin: user?.role === 'admin' });
}

const rows = (items: readonly NavItem[], active: string | null): ReactNode =>
  items.map((item) => (
    <Link
      key={item.href}
      href={item.href}
      {...externalLinkProps(item.href)}
      prefetch={true}
      className={navRowClass(item.href === active)}
      aria-current={item.href === active ? 'page' : undefined}
    >
      {item.label}
    </Link>
  ));

/** Where a nav pane sits: the shell's column, or a phone screen whose head carries Open sidebar and Ask. */
type NavPaneProps = {
  readonly variant?: 'list' | 'tree';
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
};

/** The "Drive settings" pane: the drive's settings in the SPEC's fixed order (IMC-1.11). Picking one opens it in the middle. */
export function DriveSettingsNavPane({ driveId, scope, variant = 'tree', leading, trailing }: NavPaneProps & { readonly driveId: string; readonly scope?: ReactNode }) {
  const pathname = usePathname() ?? '/';
  const drive = useDriveStore((state) => state.drives.find((entry) => entry.id === driveId));
  const access = drive === undefined ? undefined : { role: drive.role ?? (drive.isOwned ? 'OWNER' : 'MEMBER'), home: drive.kind === 'HOME' } as const;
  const items = driveSettingsNav(driveId, navContext(), access);
  return (
    <ListPane section="settings" variant={variant} title="Drive settings" scope={scope} leading={leading} trailing={trailing}>
      <nav aria-label="Drive settings">{rows(items, activeNavHref(items, pathname))}</nav>
    </ListPane>
  );
}

/** The "Account" pane: the account screens grouped You · AI · Plan & data · Connections · Other. */
export function AccountNavPane({ variant = 'tree', leading, trailing }: NavPaneProps) {
  const pathname = usePathname() ?? '/';
  const groups = useAccountNav();
  const active = activeNavHref(groups.flatMap((group) => group.items), pathname);
  return (
    <ListPane section="account" variant={variant} title="Account" leading={leading} trailing={trailing}>
      <nav aria-label="Account">
        {groups.map((group) => (
          <div key={group.label} className="flex flex-col gap-px pb-2">
            <div className={navGroupLabelClass}>{group.label}</div>
            {rows(group.items, active)}
          </div>
        ))}
      </nav>
    </ListPane>
  );
}
