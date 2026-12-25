'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { renderToolPane, type ToolPaneProps } from '../../frame/tool-pane/tool-pane.render';
import { uncoverStage } from '@/imago/retained-adapters/open-in-imago-chat';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import AgentsPastConversationsList from '@/imago/retained/components/agents/AgentsPastConversationsList';
import AgentsSidebar from '@/imago/retained/components/layout/left-sidebar/AgentsSidebar';
import { ALL_DRIVES } from '@/imago/retained/lib/dashboard/focus';
import { parseAgentSelection } from '@/lib/agents/agent-selection';
import { useSearchParams } from '@/imago/routing/navigation';
import { useAgentSurfaceStore } from '@/imago/retained/stores/agents/useAgentSurfaceStore';
import { dispatch, transactions } from '../../store/transactions';

/** On a phone the Console's screen and the drawer over it each show the pane, on one shared store. */
let mountedPanes = 0;

/**
 * The Console's pane (C-Drive-Agents): classic's Agents sidebar reused as it is. The drive's
 * environments and its own-sandbox sessions sit side by side, each session expanding to its
 * conversations, page panes and shells. Every row opens into the session's pane grid; nothing
 * here navigates away, so live shells and streaming chats survive every click. On Home, the
 * dashboard, it lists every drive's sessions, as classic's All drives focus does. While no
 * session is open, the viewer's past conversations follow the sessions (IMX-4.6).
 */
export function ConsolePane({ driveId, scope: scopeSwitch = null, allDrives = false, ...chrome }: ToolPaneProps & { readonly allDrives?: boolean }): ReactNode {
  // A pick here writes its URL from the store's drive scope. The route's AgentsSurface sets it
  // too, but a phone shows this pane as its screen without the route, so the pane sets it itself.
  // Listing every drive, a pick has no drive of its own to write: it goes to this Console's route.
  const scope = allDrives ? null : driveId;
  // As the shell reads it: the open session rides the query (consoleStage).
  const sessionOpen = parseAgentSelection(useSearchParams()?.toString() ?? '').sessionId !== null;
  useEffect(() => {
    const consolePath = `/${encodeURIComponent(driveId)}/agents`;
    const current = useAgentSurfaceStore.getState();
    // Writing what is already there would still notify the other pane, which reads it as a pick.
    if (current.driveId !== scope || current.consolePath !== consolePath) useAgentSurfaceStore.setState({ driveId: scope, consolePath });
    mountedPanes += 1;
    return () => {
      mountedPanes -= 1;
      if (mountedPanes === 0) useAgentSurfaceStore.setState({ consolePath: null });
    };
  }, [scope, driveId]);
  // Whether the click being handled selected a session. The store also changes from the address and
  // the pane grid, so only a selection made within a click here folds Imago off the session.
  const picked = useRef(false);
  // Every row here selects through the agent surface store, the same session included (a page
  // or shell row reselects it), and changes only the query. Each selection closes the phone
  // drawer, as a navigation does, so the pane it opened is not left covered; re-picking the open
  // session changes no URL, so no route effect would.
  useEffect(
    () =>
      useAgentSurfaceStore.subscribe((state, previous) => {
        if (state.driveId !== previous.driveId || state.consolePath !== previous.consolePath) return;
        uncoverStage();
        picked.current = state.selectedSessionId !== null;
      }),
    [],
  );
  return renderToolPane({
    ...chrome,
    title: 'Console',
    label: 'Console: sessions',
    scope: scopeSwitch,
    children: (
      <RetainedSurface className="bg-transparent">
        <div
          className="contents"
          onClickCapture={() => { picked.current = false; }}
          onClick={() => { if (picked.current) dispatch(transactions.foldImago, undefined); }}
        >
          <AgentsSidebar focus={allDrives ? ALL_DRIVES : undefined} />
          {/* Keyed by scope: a cursor names a position in one scope's ordering. */}
          {sessionOpen ? null : <AgentsPastConversationsList key={scope ?? 'all'} driveId={scope ?? undefined} />}
        </div>
      </RetainedSurface>
    ),
  });
}
