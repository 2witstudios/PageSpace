'use client';

import { useCallback } from 'react';
import { usePathname, useRouter } from '@/imago/routing/navigation';
import { withAllDrives } from '../drives/section-scope';
import { dispatch, transactions } from '../../store/transactions';
import { stageFor, toolViewSegment, type DriveTool } from '../stage/stage';

/** The tools whose screen is an address of its own; the Console opens a session by its query instead (consoleStage). */
export type ScreenTool = Exclude<DriveTool, 'agents'>;

/**
 * A tool's own screen, the object its pane opens (stage.ts): `/view`, or Members' `/all`.
 * The tool's bare address is its pane beside the chat.
 */
export const toolScreenHref = (driveId: string, tool: ScreenTool, search = ''): string =>
  `/${encodeURIComponent(driveId)}/${tool}/${tool === 'members' ? 'all' : toolViewSegment}${search}`;

export type ToolScreen = {
  /** Whether the tool's screen is already open beside the pane. */
  readonly onScreen: boolean;
  /**
   * Opens the screen with this query: from the pane alone it pushes the screen (so Back
   * returns to the pane), and on the screen it replaces the query in place. Either way Imago
   * folds off it where it floats. For the viewer's picks only.
   */
  readonly open: (search: string) => void;
};

export function useToolScreen(driveId: string, tool: ScreenTool, allDrives = false): ToolScreen {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  // Only this tool's own screen in this drive: the pane can sit in the phone drawer over any page.
  const here = stageFor(pathname);
  const onScreen = here.section === tool && here.driveId === driveId && here.object !== null;
  const open = useCallback(
    (search: string) => {
      dispatch(transactions.foldImago, undefined);
      if (onScreen) router.replace(withAllDrives(`${pathname}${search}`, allDrives), { scroll: false });
      else router.push(withAllDrives(toolScreenHref(driveId, tool, search), allDrives), { scroll: false });
    },
    [allDrives, driveId, onScreen, pathname, router, tool],
  );
  return { onScreen, open };
}
