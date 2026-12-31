'use client';

import { usePathname, useRouter, useSearchParams } from '@/imago/routing/navigation';
import { startTransition, useLayoutEffect, useOptimistic, useRef, useState, type ReactNode } from 'react';
import useSWR, { SWRConfig } from 'swr';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { ChatHistory } from '../../chat/chat-history/chat-history';
import { ChatTurnProvider, PageTextShownProvider, useChatAfterPage, useListAfterPage } from '../../chat/chat-after-page';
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
import { trackOpenPages } from '../access-revoked/open-pages';
import { useAccessRevoked } from '../access-revoked/use-access-revoked';
import { BrowsingScopeProvider, useBrowsingScope } from '../drives/browsing-scope';
import { DRIVES, driveStatus, drivesFrom, listedScope, type DriveSummary } from '../drives/drives';
import { useLiveDrives } from '../drives/use-live-drives';
import { PlaceDrive, ScopeSwitch } from '../drives/scope-switch';
import { addressWithSearch, carryScope, hasScope, scopeDriveOf, withScope } from '../drives/section-scope';
import { HomeDriveProvider } from '../drives/home-drive-context';
import { DRIVE_NOT_FOUND, renderNotFound } from '../not-found/not-found.render';
import { renderPaneHeader } from '../pane/pane-header';
import { ListPane } from '../list-pane/list-pane';
import { ListScroll } from '../list-pane/list-body';
import { SidebarControlsProvider } from '../list-pane/sidebar-controls';
import { AskPill, ClosePage, CloseImago, CloseSidebar, CollapseImago, ShowSidebar } from '../controls/controls';
import { EmptyMiddle } from '../empty-middle/empty-middle';
import { PageHead } from '../../files/page-head/page-head';
import { ConversationHead } from '../../messages/dm-head/conversation-head';
import { AppBanner } from '../banners/app-banner';
import { PhoneInviteFailedBanner } from '../banners/invite-failed-banner';
import { SwitchNotice } from '../switch-notice/switch-notice';
import { useNativeLinks } from '../native-links/use-native-links';
import { TabBar } from '../tabs/tab-bar';
import { useSidebarHotkey } from '../hotkeys/use-sidebar-hotkey';
import { useHotkeyPreferences } from '@/hooks/useHotkeyPreferences';
import { sectionPath } from '../tabs/tabs-model';
import type { Columns } from '../stage/columns';
import { AccountNavPane, DriveSettingsNavPane } from '../../settings/settings-nav/settings-nav-pane';
import { Rail } from '../rail/rail';
import { PhoneAsk, PhonePageAsk } from '../phone/phone-ask';
import { PhoneChatBack } from '../phone/phone-chat-back';
import { PhoneDocHead } from '../phone/phone-doc-head';
import { useKeyboardFrame } from '../viewport/use-keyboard-frame';
import { OpenSidebar, PhoneCountsProvider, PhoneDrawer } from '../phone/phone-drawer';
import { drawerListStage } from '../phone/phone-drawer-model';
import { phoneDocBodyClass } from '../phone/phone-doc-class';
import type { PaneVariant } from '../list-pane/list-pane-class';
import { useViewportTier } from '../viewport/use-viewport-tier';
import { floatsOver, type ViewportTier } from '../viewport/viewport-tier';
import { useFreshSlides } from '../pane/use-fresh-slides';
import { ResizeHandle } from '../pane-resize/resize-handle';
import { usePaneSizes } from '../pane-resize/use-pane-sizes';
import { useRowWidth } from '../pane-resize/use-row-width';
import { driveHomeHref, railDrive, railHref, tabDriveKey } from '../rail/rail-items';
import {
  consoleStage,
  isConsole,
  isHideableSection,
  isListSection,
  type ListPane as ListPaneSlot,
  stageFor,
  stageTitle,
  toolOf,
  type Stage,
} from '../stage/stage';
import { columnClass } from './shell-class';
import { layoutFor } from './workspace-layout';
import { useWorkspaceFocus } from './use-workspace-focus';
import { useClosePageNavigation } from './use-close-page-navigation';
import { dispatch, transactions } from '../../store/transactions';
import { renderShell } from './shell.render';
import { useHydrated } from './use-hydrated';
import { followedPath } from './followed-path';
import { useDesktopFrame } from './desktop-frame';
import { usePageMovesWindow } from './window-move';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { CallBarElsewhere } from '@/imago/retained-adapters/running-call';
import { OrgReauthenticationPrompt } from '@/components/auth/OrgReauthenticationPrompt';
import { OrgSurfaceBanner } from '@/components/orgs/OrgSurfaceBanner';
import { parseAgentSelection } from '@/lib/agents/agent-selection';
import { SessionToolbar } from '../../tools/agents/session-toolbar';
import { AgentOrbColorSync } from '../../metal/agent-orb/use-agent-orb-color';
import { useHello } from '../../onboarding/first-conversation/use-first-conversation';
import { Tour } from '../../onboarding/tour/tour';
import { TimezoneSync } from '@/imago/ui/frame/timezone-sync/timezone-sync';

export type ShellProps = {
  /** The route's page: it renders only the object's content. */
  readonly children: ReactNode;
  /** The viewer's Home drive, where the rail links from the driveless stages. */
  readonly homeDriveId: string | null;
  /** The viewer's drives as the server listed them for this page load; SWR revalidates them. */
  readonly initialDrives: readonly DriveSummary[];
};

const selectCollapsed = (state: UiState) => state.resources.collapsedSections;
const selectImagoCollapsed = (state: UiState) => state.resources.imagoCollapsed;
const selectImagoFolded = (state: UiState) => state.resources.imagoFolded;
const selectImagoClosed = (state: UiState) => state.resources.imagoClosed;

const selectPhoneDrawerOpen = (state: UiState) => state.resources.phoneDrawerOpen;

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
        objectDriveId={stage.driveId}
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
  if (stage.section === 'messages') return renderNewMessageLink(withScope('/dm/new', sidebarDriveId));
  if (stage.section === 'tasks' && createDriveId !== null) {
    return <NewTaskListAction driveId={createDriveId} sidebarDriveId={sidebarDriveId} />;
  }
  return null;
};

/** What a phone screen's head adds around a pane's own: Open sidebar first, Ask last. */
type PhoneHead = {
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  /** Void action, on a phone: a chat or New chat was picked from the list of chats. */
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
  // The drive choice filters no chats: it is by the message box, where it says what Imago looks at.
  if (stage.section === 'chat') return <ChatHistory drawer={variant === 'drawer'} onPick={head.onChatPick} leading={head.leading} trailing={head.trailing} />;
  const scope = hasScope(stage.section) ? <ScopeSwitch stage={stage} driveId={scopeDriveId} /> : null;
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
      <DriveSettingsNavPane driveId={stage.driveId} scope={<PlaceDrive stage={stage} />} variant={variant} leading={head.leading} trailing={head.trailing} />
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
        object={stage.object?.kind === 'page' && stage.driveId !== null ? { driveId: stage.driveId, id: stage.object.pageId } : null}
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

/** One list per section and drive choice: its state and its scroll position are kept by this. */
const listKey = (stage: Stage): string => `${scopeDriveOf(stage) ?? 'all'}:${stage.section}`;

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
    <SWRConfig value={{ fallback: { [DRIVES]: initialDrives }, use: [trackOpenPages] }}>
      <HomeDriveProvider value={props.homeDriveId}><BrowsingScopeProvider><ShellFrame {...props} /></BrowsingScopeProvider></HomeDriveProvider>
    </SWRConfig>
  );
}

function ShellFrame({ children, homeDriveId }: Omit<ShellProps, 'initialDrives'>) {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  // The native app: new-tab links route in place or open in the in-app browser, never Safari.
  useNativeLinks();
  const collapsedSections = useUiState(selectCollapsed);
  const imagoCollapsed = useUiState(selectImagoCollapsed);
  const imagoFolded = useUiState(selectImagoFolded);
  const imagoClosed = useUiState(selectImagoClosed);
  const { data } = useSWR<unknown>(DRIVES);
  useLiveDrives();
  const drives = drivesFrom(data, homeDriveId);
  // The Console's open session rides the query string; with none open, Imago holds its middle.
  const search = useSearchParams()?.toString() ?? '';
  const { closePage, opensImago: pageClosed } = useClosePageNavigation(pathname, search);
  const current = addressWithSearch(pathname, search);
  // A tapped section shows at once: the frame follows its address from the tap, in the router's own
  // transition, so it lets go exactly when the route lands (or the navigation is given up).
  const browsing = useBrowsingScope();
  const [going, setGoing] = useOptimistic<string | null>(null);
  const go = (href: string) => startTransition(() => setGoing(carryScope(href, browsing)));
  const address = going ?? current;
  const [shownPath, shownSearch = ''] = address.split(/\?(.*)/s, 2);
  // Another query is the same page: it stays mounted, with whatever is being written in it.
  const arriving = shownPath !== pathname;
  // The drive choice lives outside the route's drive access gate.
  const routeStage = listedScope(stageFor(address), drives);
  const selection = parseAgentSelection(shownSearch);
  const stage = consoleStage(routeStage, selection.sessionId !== null);
  // The Console's session bar reads the drives its pane lists: every drive when Console is switched to All drives.
  const consoleAllDrives = scopeDriveOf(stage) === null;
  const tier = useViewportTier();
  const phone = tier === 'phone';
  const phoneDrawerOpen = useUiState(selectPhoneDrawerOpen);
  const [previousAddress, setPreviousAddress] = useState(address);
  const [askedAt, setAskedAt] = useState<string | null>(null);
  // A stale route-local choice should stay closed if Back returns to this address.
  if (previousAddress !== address) {
    setPreviousAddress(address);
    setAskedAt(null);
  }
  const hydrated = useHydrated();
  // What was just opened is what the viewer wants to see: where Imago would float over it, it folds
  // to Ask. So does arriving at the narrow tier with something open, by loading there or by
  // narrowing the window: the sidebar and Imago's sheet together would leave none of it in view.
  // The Console opens by query, so its session and conversation count. The tier is unknown until
  // hydration.
  const opened = stage.object === null ? null
    : isConsole(stage) ? `${shownPath}?${selection.sessionId}&${selection.conversationId}` : shownPath;
  const settled = useRef<{ readonly opened: string | null; readonly tier: ViewportTier } | null>(null);
  useLayoutEffect(() => {
    if (!hydrated) return;
    const before = settled.current;
    settled.current = { opened, tier };
    if (!floatsOver(tier)) return dispatch(transactions.unfoldImago, undefined);
    const opens = before !== null && before.opened !== opened;
    const narrows = tier === 'narrow' && before?.tier !== 'narrow';
    if (opened !== null && (opens || narrows)) dispatch(transactions.foldImago, undefined);
    // `imagoFolded` is a dependency so a list pick made while Imago is docked leaves no fold behind.
  }, [hydrated, opened, tier, imagoFolded]);
  const missing = driveStatus(drives, stage.driveId) === 'missing';
  useAccessRevoked(stage, homeDriveId);
  const { sizes, setSize } = usePaneSizes();
  const row = useRowWidth();
  // A new person's Hello screen has the frame to itself, but for the drive and the account. In a
  // drive they were invited to, the frame stays as it is.
  const hello = useHello(stage, homeDriveId);
  const quiet = !phone && hello.shown && hello.invitation === null;
  const workspace = layoutFor(stage, {
    collapsedSections: quiet ? [...collapsedSections, 'chat'] : collapsedSections,
    imagoCollapsed: imagoCollapsed || (floatsOver(tier) && imagoFolded),
    imagoClosed: !pageClosed && imagoClosed,
    phoneDrawerOpen,
    phoneAsking: askedAt === address,
    sizes,
  }, { tier, rowWidth: row.width }, missing);
  const { list: layout, columns, docked } = workspace;
  // Bindings chosen on /account/hotkeys, for the palette's, the tab bar's and this frame's keys.
  useHotkeyPreferences();
  // ⌘B does what the head's Close sidebar / Show sidebar would; on a phone it opens or shuts the drawer.
  useSidebarHotkey(() => {
    if (phone) return dispatch(phoneDrawerOpen ? transactions.closePhoneDrawer : transactions.openPhoneDrawer, undefined);
    if (!isHideableSection(stage.section)) return;
    if (columns.pane) dispatch(transactions.collapseSection, stage.section);
    else if (columns.showSidebarIn !== null) dispatch(transactions.expandSection, stage.section);
  });
  const focus = useWorkspaceFocus(workspace);
  // Where each pane sits, not how wide it is: a window being resized starts no slide of its own.
  useFreshSlides(focus.frameRef, `${tier} ${Object.values(workspace.slots).map((slot) => slot.placement).join(' ')}`);
  const drive = drives?.find((entry) => entry.id === stage.driveId);
  const title = missing ? 'Not found' : stageTitle(stage);
  const desktopFrame = useDesktopFrame();
  const pageMovesWindow = usePageMovesWindow(desktopFrame);
  // The frame ends at the on-screen keyboard on every tier, so the composer and every screen's foot stay above it.
  const keyboardFrame = useKeyboardFrame();
  // A phone has no columns: every screen's head opens the drawer, and Ask (Imago) ends the head
  // on every screen that is not a chat. On a list or a tool, Ask opens the drive's chat.
  const phoneDrive = railDrive(stage, homeDriveId);
  const phoneChatHref = railHref(driveHomeHref(phoneDrive), stage);
  const phoneAsk = phoneChatHref === null ? null : <PhoneAsk href={phoneChatHref} />;
  const phoneLeading = <OpenSidebar />;
  const objectLeading = phone ? phoneLeading : opener(stage, columns, 'page');
  const pageTrailing = (
    <span className="flex flex-none items-center gap-1">
      {!phone && columns.askPill ? <AskPill label={askLabelFor(stage)} /> : null}
      {phone && stage.object?.kind !== 'conversation' ? phoneAsk : null}
      {columns.closePage ? <ClosePage href={sectionPath(stage, homeDriveId)} navigate={closePage} /> : null}
    </span>
  );
  const pageObject = !missing && stage.object?.kind === 'page' ? stage.object : null;
  const phoneDocument = phone && pageObject !== null;
  const chatShown = workspace.slots.chat.placement !== 'hidden';
  // A phone opened on a page draws that page before the messages of the chat behind it.
  const chatTurn = useChatAfterPage({ hydrated, pageInFront: phoneDocument && !chatShown, chatShown });
  // And before the list behind it. The sidebar draws its own list, whenever it opens.
  const listDrawn = useListAfterPage({ turn: chatTurn, pageInFront: phoneDocument && workspace.phoneScreen === 'object' });
  const objectColumn = (
    <section className={columnClass} aria-label={title}>
      {phoneDocument ? (
        <PhoneDocHead
          stage={stage}
          pageId={pageObject.pageId}
          driveKey={tabDriveKey(stage)}
          leading={phoneLeading}
          ask={<PhonePageAsk pageId={pageObject.pageId} onPress={() => setAskedAt(address)} />}
        />
      ) : pageObject !== null ? (
        <PageHead pageId={pageObject.pageId} leading={objectLeading} trailing={pageTrailing} />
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
        renderPaneHeader({ title, leading: objectLeading, actions: missing ? !phone && columns.askPill && <AskPill /> : pageTrailing })
      )}
      <div
        className={phoneDocument ? `${phoneDocBodyClass} overflow-y-auto` : 'min-h-0 flex-1 overflow-y-auto phone:phone-safe-bottom'}
        data-phone-doc-body={phoneDocument ? '' : undefined}
      >
        {missing ? renderNotFound({ ...DRIVE_NOT_FOUND, homeHref: homeHref(homeDriveId) }) : (
          arriving ? <p role="status" className="p-4 text-ink-muted">Loading…</p> : <PageTextShownProvider value={chatTurn?.take}>{children}</PageTextShownProvider>
        )}
      </div>
    </section>
  );
  const chatLeading = phone ? phoneLeading : quiet ? null : opener(stage, columns, 'imago');
  const chatColumn = (
    <ChatPane
      stage={stage}
      placement={phone ? undefined : columns.imago}
      driveName={drive?.name}
      homeDriveId={homeDriveId}
      leading={phone ? (
        <>{chatLeading}{workspace.phoneAsking && pageObject !== null
          ? <PhoneChatBack pageId={pageObject.pageId} onBack={() => setAskedAt(null)} />
          : null}</>
      ) : chatLeading}
      trailing={phone || quiet ? null : columns.collapseImago ? <CollapseImago /> : columns.closeImago ? <CloseImago /> : null}
    />
  );
  const onScopeChat = stage.section === 'chat' && stage.object === null && stage.chats !== true && stage.driveId === phoneDrive;
  const onChatPick = () => {
    dispatch(transactions.closePhoneDrawer, undefined);
    if (onScopeChat || phoneChatHref === null) return;
    go(phoneChatHref);
    router.push(phoneChatHref);
  };
  const drawerList = drawerListStage(stage, phoneDrive);
  const drawer = phone ? (
    <PhoneDrawer
      stage={stage}
      driveId={phoneDrive}
      drive={drives?.find((entry) => entry.id === scopeDriveOf(stage))}
      list={listFor(drawerList, 'drawer', homeDriveId, { onChatPick })}
      onChatPick={onChatPick}
      address={address}
      onFollow={(path) => {
        setAskedAt(null);
        if (path !== null) go(path);
      }}
    />
  ) : null;
  const frame = renderShell({
    stage,
    workspace,
    missing,
    tier,
    ...focus,
    columnsRowRef: row.ref,
    drawer,
    leftHandle: docked.left === null ? null : (
      <ResizeHandle column="left" {...docked.left} edge={workspace.slots.list.right} onResize={(width) => setSize('left', width)} />
    ),
    imagoHandle: docked.imago === null ? null : (
      <ResizeHandle column="imago" {...docked.imago} edge={workspace.slots.chat.left} onResize={(width) => setSize('imago', width)} />
    ),
    onDismissImago: () => dispatch(transactions.collapseImago, undefined),
    // A row for what is already open, or for the same screen with another query, opens nothing new
    // for the effect above, so its click uncovers it here. Lists whose controls are buttons fold
    // Imago themselves: the address alone cannot tell their picks from a redirect.
    // Any other row shows where it goes at once, as a section does.
    onRowClick: (event) => {
      const path = event.target instanceof Element && event.target.closest('[data-slot="list"]') !== null ? followedPath(event) : null;
      if (path === null) return;
      if (workspace.chatOverlay && path.split('?', 1)[0] === pathname) dispatch(transactions.foldImago, undefined);
      go(path);
    },
    hydrated,
    desktopFrame,
    pageMovesWindow,
    keyboardFrame,
    rail: (
      <Rail
        stage={routeStage}
        layout={layout}
        imagoOver={workspace.chatOverlay}
        homeDriveId={homeDriveId}
        quiet={quiet}
        onGo={go}
        brand={
          <BrandChip currentId={scopeDriveOf(stage)} drives={drives} />
        }
        footer={<AvatarMenu active={stage.section === 'account'} />}
      />
    ),
    banner: <>{phone ? <PhoneInviteFailedBanner /> : <AppBanner />}<SwitchNotice /><RetainedSurface fill={false}><OrgSurfaceBanner /><CallBarElsewhere /></RetainedSurface></>,
    tabBar: quiet ? null : <TabBar stage={stage} driveKey={tabDriveKey(stage)} homeHref={phoneChatHref} />,
    list: missing || stage.list === 'closed' || !listDrawn ? null : (
      <ListScroll key={listKey(stage)} id={listKey(stage)}>
        {listFor(stage, stage.list, homeDriveId, phone ? { leading: phoneLeading, trailing: phoneAsk, onChatPick } : undefined)}
      </ListScroll>
    ),
    object: objectColumn,
    chat: <ChatTurnProvider value={chatTurn}>{chatColumn}</ChatTurnProvider>,
    empty: <EmptyMiddle driveId={scopeDriveOf(stage)} leading={opener(stage, columns, 'empty')} />,
    palette: <><CommandPalette stage={routeStage} homeDriveId={homeDriveId} drives={drives} /><RetainedSurface fill={false}><OrgReauthenticationPrompt /></RetainedSurface></>,
  });
  return <>
    <SidebarControlsProvider><PhoneCountsProvider>{frame}</PhoneCountsProvider></SidebarControlsProvider>
    <TimezoneSync />
    <AgentOrbColorSync />
    <Tour driveId={phoneDrive} homeDriveId={homeDriveId} />
  </>;
}
