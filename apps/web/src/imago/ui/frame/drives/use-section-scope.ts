'use client';

import { usePathname, useSearchParams } from '@/imago/routing/navigation';
import { addressWithSearch, ALL_DRIVES_SCOPE, SCOPE_PARAM } from './section-scope';

export const useRouteAddress = (): string => {
  const pathname = usePathname() ?? '/';
  const search = useSearchParams()?.toString() ?? '';
  return addressWithSearch(pathname, search);
};

export const useAllDrives = (driveId: string | null): boolean => {
  const scope = useSearchParams()?.get(SCOPE_PARAM);
  return driveId === null || scope === ALL_DRIVES_SCOPE;
};
