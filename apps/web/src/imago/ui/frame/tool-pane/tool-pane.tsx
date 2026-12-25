'use client';

import type { ReactNode } from 'react';
import type { DriveTool, Stage } from '../stage/stage';
import { CalendarPane } from '../../tools/calendar/calendar-pane';
import { ConsolePane } from '../../tools/agents/console-pane';
import { WorkflowsPane } from '../../tools/workflows/workflows-pane';
import { ActivityPane } from '../../tools/activity/activity-pane';
import { MembersPane } from '../../tools/members/members-pane';
import { TrashPane } from '../../tools/trash/trash-pane';
import { PlaceDrive, ScopeSwitch } from '../drives/scope-switch';
import { hasScope, scopeDriveOf } from '../drives/section-scope';

import type { ToolPaneProps } from './tool-pane.render';

/**
 * A drive tool's pane, in the shell's left column (SPEC v3.2: every left pane collapses with
 * Close sidebar). The rail opens it alone beside the chat; picking something in it opens the
 * tool's screen in the middle. Calendar, Console and Activity carry a scope switch in their
 * head: this drive, or every drive. Workflows, Members and Trash show one drive, picked there.
 */
export function ToolPane({ tool, driveId, stage, ...chrome }: Omit<ToolPaneProps, 'scope'> & { readonly tool: DriveTool; readonly stage: Stage }): ReactNode {
  const scoped = hasScope(tool) ? tool : null;
  const sidebarDriveId = scopeDriveOf(stage);
  const allDrives = scoped !== null && sidebarDriveId === null;
  const scope = scoped === null ? <PlaceDrive stage={stage} /> : <ScopeSwitch stage={stage} driveId={sidebarDriveId} />;
  switch (tool) {
    case 'calendar':
      return <CalendarPane {...chrome} driveId={driveId} scope={scope} allDrives={allDrives} />;
    case 'agents':
      return <ConsolePane {...chrome} driveId={driveId} scope={scope} allDrives={allDrives} />;
    case 'workflows':
      return <WorkflowsPane {...chrome} driveId={driveId} scope={scope} />;
    case 'activity':
      return <ActivityPane {...chrome} driveId={driveId} scope={scope} allDrives={allDrives} />;
    case 'members':
      return <MembersPane {...chrome} driveId={driveId} scope={scope} />;
    case 'trash':
      return <TrashPane {...chrome} driveId={driveId} scope={scope} />;
  }
}
