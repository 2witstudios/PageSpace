'use client';

import { useCallback, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from '@/imago/routing/navigation';
import { ALL_DRIVES_SCOPE, SCOPE_PARAM, withAllDrives } from '../../frame/drives/section-scope';
import { stageFor, toolViewSegment } from '../../frame/stage/stage';
import { toolScreenHref } from '../../frame/tool-pane/tool-screen';
import { parseCalendarState, withCalendarPatch, type CalendarPatch, type CalendarState } from './calendar-state';

/**
 * The calendar's URL state, read by the pane and the middle alike. On the calendar's screen
 * `update` replaces the address; from the pane anywhere else (beside the chat, or in the phone
 * drawer over a page) a date picked or Event opens the screen. Given the pane's drive, "the
 * calendar's screen" is that drive's alone, and the screen it opens is that drive's.
 */
export function useCalendarState(driveId?: string, allDrives?: boolean): { readonly state: CalendarState; readonly update: (patch: CalendarPatch) => void } {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const search = params.toString();
  const state = useMemo(() => parseCalendarState(new URLSearchParams(search), new Date()), [search]);
  const update = useCallback(
    (patch: CalendarPatch) => {
      const next = withCalendarPatch(search, patch);
      const aggregate = allDrives ?? new URLSearchParams(search).get(SCOPE_PARAM) === ALL_DRIVES_SCOPE;
      const here = stageFor(pathname);
      const onScreen = here.section === 'calendar' && here.object !== null && (driveId === undefined || here.driveId === driveId);
      if (onScreen) router.replace(`${pathname}${next}`, { scroll: false });
      else if (driveId !== undefined) router.push(withAllDrives(toolScreenHref(driveId, 'calendar', next), aggregate), { scroll: false });
      else router.push(`${pathname}/${toolViewSegment}${next}`, { scroll: false });
    },
    [allDrives, driveId, pathname, router, search],
  );
  return { state, update };
}
