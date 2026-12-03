'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import useSWR, { SWRConfig } from 'swr';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { ChatHistory } from '../../chat/chat-history/chat-history';
import { ChatPane } from '../../chat/chat-pane/chat-pane';
import { FilesPane } from '../../files/files-pane/files-pane';
import { MessagesPane } from '../../messages/messages-pane/messages-pane';
import { renderNewMessageLink } from '../../messages/messages-pane/messages-pane.render';
import { CommandPalette } from '../../palette/palette/palette';
import { NewTaskListAction, TasksPane } from '../../tasks/tasks-pane/tasks-pane';
import { ToolPane } from '../tool-pane/tool-pane';
import { askLabelFor } from '../controls/ask-label';
import { AvatarMenu } from '../avatar-menu/avatar-menu';
import { BrandChip } from '../brand-chip/brand-chip';
import { DRIVES, driveStatus, drivesFrom, type DriveSummary } from '../drives/drives';
import { useLiveDrives } from '../drives/use-live-drives';
import { ScopeSwitch } from '../drives/scope-switch';
import { addressWithSearch, hasScope, scopeDriveOf, withDmScope } from '../drives/section-scope';
import { HomeDriveProvider } from '../drives/home-drive-context';
import { DRIVE_NOT_FOUND, renderNotFound } from '../not-found/not-found.render';
import { renderPaneHeader } from '../pane/pane-header';
import { ListPane } from '../list-pane/list-pane';
import { AskPill, ClosePage, CloseImago, CloseSidebar, CollapseImago, ShowSidebar } from '../controls/controls';
import { EmptyMiddle } from '../empty-middle/empty-middle';
import { PageHead } from '../../files/page-head/page-head';
import { ConversationHead } from '../../messages/dm-head/conversation-head';
import { AppBanner } from '../banners/app-banner';
import { TabBar } from '../tabs/tab-bar';
import { sectionPath } from '../tabs/tabs-model';
import { columnsFor, type Columns } from '../stage/columns';
import { AccountNavPane, DriveSettingsNavPane } from '../../settings/settings-nav/settings-nav-pane';
import { Rail } from '../rail/rail';
import { PhoneAsk, PhonePageAsk } from '../phone/phone-ask';
import { PhoneChatBack } from '../phone/phone-chat-back';
import { PhoneDocHead } from '../phone/phone-doc-head';
import { OpenSidebar, PhoneCountsProvider, PhoneDrawer } from '../phone/phone-drawer';
import { drawerStageFor } from '../phone/phone-drawer-model';
import { phoneDocBodyClass } from '../phone/phone-doc-class';
import type { PaneVariant } from '../list-pane/list-pane-class';
import { renderPhoneShell } from '../phone/phone-shell.render';
import { useViewportTier } from '../viewport/use-viewport-tier';
import { ResizeHandle } from '../pane-resize/resize-handle';
import { usePaneSizes } from '../pane-resize/use-pane-sizes';
import { TOKEN_WIDTHS, dockedColumns } from '../pane-resize/pane-sizes';
import { useRowWidth } from '../pane-resize/use-row-width';
import { driveHomeHref, railDrive, railHref, tabDriveKey } from '../rail/rail-items';
import {
  consoleStage,
  isConsole,
  isHideableSection,
  type HideableSection,
  isListSection,
  type ListPane as ListPaneSlot,
  paneLayout,
  stageFor,
  stageTitle,
  toolOf,
  type PaneLayout,
  type Stage,
} from '../stage/stage';
import { columnClass } from './shell-class';
import { dispatch, transactions } from '../../store/transactions';
import { renderShell } from './shell.render';
import { useHydrated } from './use-hydrated';
import { useDesktopFrame } from './desktop-frame';
import { RetainedSurface } from '@/retained-adapters/retained-provider';
import { OrgReauthenticationPrompt } from '@/retained/components/auth/OrgReauthenticationPrompt';
import { OrgSurfaceBanner } from '@/retained/components/orgs/OrgSurfaceBanner';
import { parseAgentSelection } from '@/retained/lib/agents/agent-selection';
import { SessionToolbar } from '../../tools/agents/session-toolbar';
import { TimezoneSync } from '@/ui/frame/timezone-sync/timezone-sync';

export type ShellProps = {
  /** The route's page: it renders only the object's content. */
  readonly children: ReactNode;
  /** The viewer's Home drive, where the rail links from the driveless stages. */
  readonly homeDriveId: string | null;
  /** The viewer's drives as the server listed them for this page load; SWR revalidates them. */
  readonly initialDrives: readonly DriveSummary[];
};

const selectCollapsed = (state: UiState) => state.resources.collapsedSections;
const selectPaneSheetOpen = (state: UiState) => state.resources.paneSheetOpen;
const selectImagoCollapsed = (state: UiState) => state.resources.imagoCollapsed;
const selectImagoClosed = (state: UiState) => state.resources.imagoClosed;

/**
 * A drive the API does not list for the viewer (it lists every drive they
 * can reach): only the object column opens, holding the not-found object,
 * whatever section the address named.
 */
const notFoundLayout: PaneLayout = { list: 'closed', listHidden: false, object: true };

const notFoundColumns: Columns = {
  pane: false,
  page: true,
  imago: 'docked',
  paneSheet: false,
  showSidebarIn: null,
  askPill: false,
  collapseImago: true,
  closeImago: false,
  closePage: false,
};

const homeHref = (homeDriveId: string | null): string | null =>
  homeDriveId === null ? null : `/${encodeURIComponent(homeDriveId)}`;

/** A section's rows: channels and DMs in Messages, the drive's task lists in Tasks. */
const rowsFor = (stage: Stage, homeDriveId: string | null): ReactNode => {
  const scopeDriveId = scopeDriveOf(stage);
  if (stage.section === 'messages') {
    return (
      <MessagesPane
        driveId={scopeDriveId}
        selectedPageId={stage.object?.kind === 'page' ? stage.object.pageId : null}
        selectedConversationId={stage.object?.kind === 'conversation' ? stage.object.conversationId : null}
      />
    );
  }
  const anchorDriveId = scopeDriveId ?? homeDriveId ?? stage.driveId;
  if (stage.section === 'tasks' && anchorDriveId !== null) {
    return (
      <TasksPane
        driveId={anchorDriveId}
        sidebarDriveId={scopeDriveId}
        selectedPageId={stage.object?.kind === 'page' ? stage.object.pageId : null}
        selectedViewId={stage.object?.kind === 'taskView' ? stage.object.viewId : null}
      />
    );
  }
  return null;
};

/** A section's head control, ahead of Close sidebar: a new list in Tasks, a new message in Messages. */
const headActionsFor = (stage: Stage, homeDriveId: string | null): ReactNode => {
  const sidebarDriveId = scopeDriveOf(stage);
  const createDriveId = sidebarDriveId ?? homeDriveId;
  if (stage.section === 'messages') return renderNewMessageLink(withDmScope('/dm/new', sidebarDriveId));
  if (stage.section === 'tasks' && createDriveId !== null) {
    return <NewTaskListAction driveId={createDriveId} sidebarDriveId={sidebarDriveId} />;
  }
  return null;
};

/** What a phone screen's head adds around a pane's own: Open sidebar first, Ask last. */
type PhoneHead = {
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  /** Void action, in the drawer: a chat or New chat was picked from Chat history. */
  readonly onChatPick?: () => void;
};

/**
 * The left pane: the chat's history, a section's list or tree, or the settings and account
 * navs. Files draws its own pane, since its head carries New page beside Close sidebar. The
 * phone drawer draws the same panes in its `drawer` variant; a phone screen hands its head's
 * Open sidebar and Ask in.
 */
const listFor = (stage: Stage, list: ListPaneSlot | 'drawer', homeDriveId: string | null, head: PhoneHead = {}): ReactNode => {
  if (list === 'closed') return null;
  const variant: PaneVariant = list;
  const scopeDriveId = scopeDriveOf(stage);
  const scope = hasScope(stage.section) ? <ScopeSwitch stage={stage} driveId={scopeDriveId} /> : null;
  if (stage.section === 'chat') return <ChatHistory scope={scope} drawer={variant === 'drawer'} onPick={head.onChatPick} />;
  const tool = toolOf(stage);
  if (tool !== null) {
    return stage.driveId === null ? null : (
      <ToolPane
        tool={tool}
        stage={stage}
        driveId={stage.driveId}
        variant={variant}
        leading={head.leading}
        trailing={head.trailing}
        close={<CloseSidebar section={tool} />}
      />
    );
  }
  // The navs are never a drawer section: Drive settings sits behind the drawer's footer.
  if (stage.section === 'settings') {
    return stage.driveId === null || variant === 'drawer' ? null : (
      <DriveSettingsNavPane driveId={stage.driveId} variant={variant} leading={head.leading} trailing={head.trailing} />
    );
  }
  if (stage.section === 'account') return variant === 'drawer' ? null : <AccountNavPane variant={variant} leading={head.leading} trailing={head.trailing} />;
  if (!isListSection(stage.section)) return null;
  if (stage.section === 'files') {
    return (
      <FilesPane
        driveId={scopeDriveId}
        createDriveId={scopeDriveId ?? homeDriveId}
        scope={scope}
        selectedPageId={stage.object?.kind === 'page' ? stage.object.pageId : null}
        variant={variant}
        title={stageTitle(stage)}
        leading={head.leading}
        trailing={head.trailing}
      />
    );
  }
  return (
    <ListPane
      section={stage.section}
      variant={variant}
      title={stageTitle(stage)}
      actions={headActionsFor(stage, homeDriveId)}
      scope={scope}
      leading={head.leading}
      trailing={head.trailing}
    >
      {rowsFor(stage, homeDriveId)}
    </ListPane>
  );
};

/** Show sidebar, in whichever head comes first while the pane is closed. */
const opener = (stage: Stage, columns: Columns, at: Columns['showSidebarIn']): ReactNode =>
  columns.showSidebarIn === at && isHideableSection(stage.section) ? <ShowSidebar section={stage.section} /> : null;

/**
 * The one persistent frame, mounted once by the (shell) layout. Routes are
 * addresses: the shell reads the URL, derives the stage and moves its panes,
 * and the route's output fills only the object slot. The hamburger sits in
 * the leading slot of the object's header.
 */
export function Shell({ initialDrives, ...props }: ShellProps) {
  return (
    <SWRConfig value={{ fallback: { [DRIVES]: initialDrives } }}>
      <HomeDriveProvider value={props.homeDriveId}><ShellFrame {...props} /></HomeDriveProvider>
    </SWRConfig>
  );
}

function ShellFrame({ children, homeDriveId }: Omit<ShellProps, 'initialDrives'>) {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const collapsedSections = useUiState(selectCollapsed);
  const imagoCollapsed = useUiState(selectImagoCollapsed);
  const imagoClosed = useUiState(selectImagoClosed);
  const { data } = useSWR<unknown>(DRIVES);
  useLiveDrives();
  const drives = drivesFrom(data, homeDriveId);
  // The Console's open session rides the query string; with none open, Imago holds its middle.
  const search = useSearchParams()?.toString() ?? '';
  const parsedStage = stageFor(addressWithSearch(pathname, search));
  // A DM's optional sidebar drive lives outside the route's drive access gate.
  const sidebarDriveId = scopeDriveOf(parsedStage);
  const unlistedDmScope = parsedStage.driveId === null && sidebarDriveId !== null
    && driveStatus(drives, sidebarDriveId) !== 'listed';
  const routeStage = unlistedDmScope ? { ...parsedStage, scopeDriveId: null } : parsedStage;
  const stage = consoleStage(routeStage, parseAgentSelection(search).sessionId !== null);
  // The Console's session bar reads the drives its pane lists: every drive when Console is switched to All drives.
  const consoleAllDrives = scopeDriveOf(stage) === null;
  const tier = useViewportTier();
  const phone = tier === 'phone';
  const paneSheetOpen = useUiState(selectPaneSheetOpen);
  // Navigating from the narrow pane sheet closes it, so the page it opened is not left covered.
  // (A Console pick changes only the query; the Console pane closes the sheet itself.)
  useEffect(() => {
    dispatch(transactions.closePaneSheet, undefined);
  }, [pathname, routeStage.scopeDriveId]);
  // Below 1024px (not phone) the pane is a sheet: hidden until Show sidebar, whatever desktop remembers.
  const sheetSections = (): readonly HideableSection[] =>
    !isHideableSection(stage.section)
      ? collapsedSections
      : paneSheetOpen
        ? collapsedSections.filter((entry) => entry !== stage.section)
        : [...collapsedSections, stage.section];
  const effectiveCollapsed = tier === 'narrow' ? sheetSections() : collapsedSections;
  const missing = driveStatus(drives, stage.driveId) === 'missing';
  // A phone has no left pane to collapse: its list is a screen of its own.
  const layout = missing ? notFoundLayout : paneLayout(stage, { collapsedSections: phone ? [] : effectiveCollapsed });
  const columns = missing
    ? notFoundColumns
    : columnsFor(
        stage,
        {
          paneCollapsed: !phone && isHideableSection(stage.section) && effectiveCollapsed.includes(stage.section),
          imagoCollapsed,
          imagoClosed,
        },
        tier,
      );
  const drive = drives?.find((entry) => entry.id === stage.driveId);
  const title = missing ? 'Not found' : stageTitle(stage);
  const hydrated = useHydrated();
  // Ask on a phone page opens Imago full-screen; it is the page it was asked on, so leaving the page ends it.
  const [askedAt, setAskedAt] = useState<string | null>(null);
  const desktopFrame = useDesktopFrame();
  const { sizes, setSize } = usePaneSizes();
  const row = useRowWidth();
  // A phone has no columns: every screen's head opens the drawer, and Ask (Imago) ends the head
  // on every screen that is not a chat. On a list or a tool, Ask opens the drive's chat.
  const phoneDrive = railDrive(stage, homeDriveId);
  const phoneChatHref = railHref(driveHomeHref(phoneDrive), stage, 'chat');
  const phoneAsk = phoneChatHref === null ? null : <PhoneAsk href={phoneChatHref} />;
  const phoneLeading = <OpenSidebar />;
  const objectLeading = phone ? phoneLeading : opener(stage, columns, 'page');
  const pageTrailing = (
    <span className="flex flex-none items-center gap-1">
      {columns.askPill ? <AskPill label={askLabelFor(stage)} /> : null}
      {phone && stage.object?.kind !== 'conversation' ? phoneAsk : null}
      {columns.closePage ? <ClosePage href={sectionPath(stage, homeDriveId)} /> : null}
    </span>
  );
  const objectColumn = (
    <section className={columnClass} aria-label={title}>
      {!missing && stage.object?.kind === 'page' ? (
        <PageHead pageId={stage.object.pageId} leading={objectLeading} trailing={pageTrailing} />
      ) : !missing && stage.object?.kind === 'conversation' ? (
        <ConversationHead conversationId={stage.object.conversationId} leading={objectLeading} trailing={pageTrailing} />
      ) : !missing && isConsole(stage) ? (
        // The open session's bar is the Console's head; it closes the session, not the route.
        <SessionToolbar
          driveId={consoleAllDrives ? undefined : stage.driveId ?? undefined}
          leading={objectLeading}
          trailing={phone ? phoneAsk : columns.askPill ? <AskPill label={askLabelFor(stage)} /> : null}
        />
      ) : (
        renderPaneHeader({ title, leading: objectLeading, actions: missing ? null : pageTrailing })
      )}
      <div className="min-h-0 flex-1 overflow-y-auto phone:phone-safe-bottom">
        {missing ? renderNotFound({ ...DRIVE_NOT_FOUND, homeHref: homeHref(homeDriveId) }) : (
          children
        )}
      </div>
    </section>
  );
  const chatLeading = phone && stage.section === 'chat'
    ? <>{phoneLeading}<ScopeSwitch stage={stage} driveId={scopeDriveOf(stage)} /></>
    : phone ? phoneLeading : opener(stage, columns, 'imago');
  const chatColumn = (
    <ChatPane
      stage={stage}
      driveName={drive?.name}
      homeDriveId={homeDriveId}
      leading={chatLeading}
      trailing={columns.collapseImago ? <CollapseImago /> : columns.closeImago ? <CloseImago /> : null}
    />
  );
  if (phone) {
    const pageObject = !missing && stage.object?.kind === 'page' ? stage.object : null;
    const asking = pageObject !== null && askedAt === pathname;
    // A page on a phone: its 52px head over the body; the toolbar docks over the keyboard while editing (C-Resp-Phone-Doc).
    const phoneObject =
      pageObject === null ? (
        objectColumn
      ) : (
        <section className={columnClass} aria-label={title}>
          <PhoneDocHead
            stage={stage}
            pageId={pageObject.pageId}
            driveKey={tabDriveKey(stage)}
            leading={phoneLeading}
            ask={<PhonePageAsk pageId={pageObject.pageId} onPress={() => setAskedAt(pathname)} />}
          />
          <div className={`${phoneDocBodyClass} overflow-y-auto`} data-phone-doc-body="">{children}</div>
        </section>
      );
    // Full-screen Imago over the page, Back in its head (C-Resp-Phone-Chat).
    const phoneChat = (
      <ChatPane
        stage={stage}
        driveName={drive?.name}
        homeDriveId={homeDriveId}
        leading={pageObject === null ? phoneLeading : <>{phoneLeading}<PhoneChatBack pageId={pageObject.pageId} onBack={() => setAskedAt(null)} /></>}
        trailing={null}
      />
    );
    // One column (C-Resp-Phone-Tree): the page the URL names; else the section's own screen.
    const listScreen = missing ? null : listFor(stage, layout.list, homeDriveId, { leading: phoneLeading, trailing: phoneAsk });
    const screen =
      asking
        ? phoneChat
        : stage.object !== null || missing
        ? phoneObject
        : stage.section === 'chat'
          ? chatColumn
          : (listScreen ?? objectColumn);
    // A history pick changes the conversation in place. Open Chat if the drawer is over another screen.
    const onScopeChat = stage.section === 'chat' && stage.object === null && stage.driveId === phoneDrive;
    const onChatPick = () => {
      dispatch(transactions.closePhoneDrawer, undefined);
      if (!onScopeChat && phoneChatHref !== null) router.push(phoneChatHref);
    };
    return <PhoneCountsProvider>{renderPhoneShell({
      stage,
      hydrated,
      screen: <><RetainedSurface fill={false}><OrgSurfaceBanner /></RetainedSurface>{screen}</>,
      drawer: (
        <PhoneDrawer
          stage={stage}
          driveId={phoneDrive}
          drive={drives?.find((entry) => entry.id === scopeDriveOf(stage))}
          list={(section) => listFor(drawerStageFor(stage, section, phoneDrive), 'drawer', homeDriveId, { onChatPick })}
        />
      ),
      palette: <><CommandPalette stage={routeStage} homeDriveId={homeDriveId} drives={drives} /><RetainedSurface fill={false}><OrgReauthenticationPrompt /></RetainedSurface></>,
    })}</PhoneCountsProvider>;
  }
  // Only a docked column drags: the narrow pane sheet and the Imago overlay keep their token widths.
  const docked = dockedColumns(sizes, row.width, {
    left: !columns.pane || columns.paneSheet || layout.list === 'closed'
      ? null
      : tier === 'overlay' ? TOKEN_WIDTHS.paneOverlay : layout.list === 'list' ? TOKEN_WIDTHS.listPane : TOKEN_WIDTHS.treePane,
    imago: columns.imago === 'docked' ? TOKEN_WIDTHS.chatPane : null,
  });
  return <>{renderShell({
    stage,
    layout,
    columns,
    tier,
    leftSize: docked.left?.size,
    imagoSize: docked.imago?.size,
    columnsRowRef: row.ref,
    leftHandle: docked.left === null ? null : (
      <ResizeHandle column="left" {...docked.left} onResize={(width) => setSize('left', width)} />
    ),
    imagoHandle: docked.imago === null ? null : (
      <ResizeHandle column="imago" {...docked.imago} onResize={(width) => setSize('imago', width)} />
    ),
    onDismissImago: () => dispatch(transactions.collapseImago, undefined),
    onDismissPane: () => {
      if (isHideableSection(stage.section)) dispatch(transactions.collapseSection, stage.section);
    },
    hydrated,
    desktopFrame,
    rail: (
      <Rail
        stage={routeStage}
        layout={layout}
        homeDriveId={homeDriveId}
        brand={
          <BrandChip currentId={scopeDriveOf(stage)} drives={drives} />
        }
        footer={<AvatarMenu active={stage.section === 'account'} />}
      />
    ),
    banner: <><AppBanner /><RetainedSurface fill={false}><OrgSurfaceBanner /></RetainedSurface></>,
    tabBar: <TabBar stage={stage} driveKey={tabDriveKey(stage)} homeHref={phoneChatHref} />,
    list: missing ? null : listFor(stage, layout.list, homeDriveId),
    object: objectColumn,
    chat: chatColumn,
    empty: <EmptyMiddle driveId={scopeDriveOf(stage)} leading={opener(stage, columns, 'empty')} />,
    palette: <><CommandPalette stage={routeStage} homeDriveId={homeDriveId} drives={drives} /><RetainedSurface fill={false}><OrgReauthenticationPrompt /></RetainedSurface></>,
  })}<TimezoneSync /></>;
}
