'use client';

import { usePathname } from '@/imago/retained-adapters/navigation';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import { orgIdForSurface } from '@/imago/retained/lib/orgs/org-surface';

/** The org the current screen belongs to, when the viewer is a member of it (orgIdForSurface); undefined otherwise. */
export function useSurfaceOrgId(): string | undefined {
  const pathname = usePathname();
  const drives = useDriveStore((state) => state.drives);
  const { orgById } = useMyOrganizations();
  return orgIdForSurface((orgId) => orgById(orgId) !== null, pathname, drives) ?? undefined;
}
