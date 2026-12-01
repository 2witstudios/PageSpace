"use client";

import { useAuth } from "@/hooks/useAuth";
import { useSocket } from "@/hooks/useSocket";
import { useAccessRevocation } from "@/hooks/useAccessRevocation";
import { useOrgRealtime } from "@/hooks/useOrgs";
import { useSurfaceOrgId } from "@/hooks/useSurfaceOrgId";
import { OrgSurfaceBanner } from "@/components/orgs/OrgSurfaceBanner";
import { useNotificationToasts } from "@/hooks/useNotificationToasts";
import { useDesktopNotifications } from "@/hooks/useDesktopNotifications";
import { useNativeBadgeSync } from "@/hooks/useNativeBadgeSync";
import { useAppleTransactionObserver } from "@/hooks/useAppleTransactionObserver";
import TopBar from "@/components/layout/main-header";
import MemoizedSidebar from "@/components/layout/left-sidebar/MemoizedSidebar";
import CenterPanel from "@/components/layout/middle-content/CenterPanel";
import RightPanel from "@/components/layout/right-sidebar";
import { NavigationProvider } from "@/components/layout/NavigationProvider";
import { TabBar } from "@/components/layout/tabs";
import { GlobalChatProvider } from "@/contexts/GlobalChatContext";
import { GlobalConversationDeepLink } from "@/components/notifications/GlobalConversationDeepLink";
import { VoiceSessionProvider } from "@/contexts/VoiceSessionContext";
import { useBreakpoint } from "@/hooks/useBreakpoint";
import { motion, AnimatePresence } from "motion/react";
import { DebugPanel } from "./DebugPanel";
import { OrgReauthenticationPrompt } from "@/components/auth/OrgReauthenticationPrompt";
import { useLayoutStore } from "@/stores/useLayoutStore";
import { useHasHydrated } from "@/hooks/useHasHydrated";
import { usePerformanceMonitor } from "@/hooks/usePerformanceMonitor";
import { useIOSKeyboardInit } from "@/hooks/useIOSKeyboardInit";
import { dismissKeyboard } from "@/hooks/useMobileKeyboard";
import { useDeviceTier } from "@/hooks/useDeviceTier";
import { useTabSync } from "@/hooks/useTabSync";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { useEditingStore } from "@/stores/useEditingStore";
import { useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef } from "react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { VoiceSessionBridge } from "@/components/ai/voice/realtime";
import { decideReveal } from "@/lib/ai/realtime/voice-reveal";
import type { VoiceSurface } from "@/lib/ai/realtime/voice-binding";
import {
  LEFT_SIDEBAR_MAX_SIZE,
  MAIN_MIN_SIZE,
  RIGHT_SIDEBAR_MAX_SIZE,
  SIDEBAR_MIN_SIZE,
  buildResizablePanelLayout,
  getLeftSidebarSizeFromLayout,
  getRightSidebarSizeFromLayout,
  type ResizablePanelLayout,
} from "@/components/layout/panel-layout";
import { shouldShowAuthLoadingScreen } from "@/components/layout/shouldShowAuthLoadingScreen";

const panelContainerClassName =
  "h-full w-full min-h-0 min-w-0 overflow-hidden @container";

interface LayoutProps {
  children?: React.ReactNode;
}

/**
 * Radix focuses the first tabbable descendant when a sheet opens. On phones that is
 * the sidebar search input (or the assistant textarea), which pops the keyboard over
 * the panel the user just opened. Cancel that and focus the sheet container instead
 * so focus still enters the modal for keyboard and screen-reader users.
 */
function focusSheetContainer(event: Event) {
  event.preventDefault();
  if (event.currentTarget instanceof HTMLElement) {
    event.currentTarget.focus();
  }
}

function Layout({ children }: LayoutProps) {
  const { isLoading, isAuthenticated } = useAuth();
  // Has THIS mount observed a successful auth check yet? Starts false on every fresh
  // mount regardless of what isAuthenticated was optimistically restored to from
  // localStorage — see shouldShowAuthLoadingScreen's doc comment. Mutated inline
  // during render (not an effect): the very render where isLoading first resolves to
  // false while authenticated is exactly the render that no longer needs the ref, so
  // there is no one-tick lag to matter for.
  const hasConfirmedAuthRef = useRef(false);
  if (isAuthenticated && !isLoading) {
    hasConfirmedAuthRef.current = true;
  }
  // Did THIS mount actually render the boot screen below? That — not the mere
  // fact of mounting — is what "cold boot" means for the entrance animation.
  // `Layout` is mounted by three sibling layout clients (DashboardLayoutClient,
  // SettingsLayoutClient, NotificationsLayoutClient), so navigating between
  // /dashboard, /settings and /notifications unmounts one Layout and mounts
  // another. Applying the animation unconditionally therefore faded the whole
  // shell out and back in on ordinary navigation. Set inline during render,
  // matching hasConfirmedAuthRef above: the spinner return happens in the same
  // render pass, so the flag is already correct when the gate finally opens.
  const showedBootScreenRef = useRef(false);
  const router = useRouter();
  const isSheetBreakpoint = useBreakpoint("(max-width: 1023px)");

  // Use selective Zustand subscriptions to prevent re-renders when unrelated store values change
  // This ensures Layout only re-renders when these specific sidebar values actually change
  const leftSidebarOpen = useLayoutStore(state => state.leftSidebarOpen);
  const rightSidebarOpen = useLayoutStore(state => state.rightSidebarOpen);
  const toggleLeftSidebar = useLayoutStore(state => state.toggleLeftSidebar);
  const toggleRightSidebar = useLayoutStore(state => state.toggleRightSidebar);
  const setRightSidebarOpen = useLayoutStore(state => state.setRightSidebarOpen);

  // Mobile sheet state from store (allows other components to control sheets)
  const leftSheetOpen = useLayoutStore(state => state.leftSheetOpen);
  const rightSheetOpen = useLayoutStore(state => state.rightSheetOpen);
  const setLeftSheetOpen = useLayoutStore(state => state.setLeftSheetOpen);
  const setRightSheetOpen = useLayoutStore(state => state.setRightSheetOpen);

  // Desktop overlay state (1024-1279px) — transient, starts closed each load
  const leftOverlayOpen = useLayoutStore(state => state.leftOverlayOpen);
  const setLeftOverlayOpen = useLayoutStore(state => state.setLeftOverlayOpen);
  const setRightSidebarPageTab = useLayoutStore(state => state.setRightSidebarPageTab);

  const hasHydrated = useHasHydrated();
  const shouldOverlaySidebarsDefault = useBreakpoint("(max-width: 1279px)");
  const { isTablet } = useDeviceTier();

  // On tablet (iPad), both sidebars become persistent at 1024px+ (landscape)
  // instead of 1280px+, giving iPad persistent navigation and assistant sidebars
  // while keeping all other views mobile-optimized (handled by useMobile() returning true for tablets).
  const shouldOverlayLeftSidebar = isTablet ? isSheetBreakpoint : shouldOverlaySidebarsDefault;
  const shouldOverlayRightSidebar = isTablet ? isSheetBreakpoint : shouldOverlaySidebarsDefault;

  const leftSidebarSize = useLayoutStore(state => state.leftSidebarSize);
  const rightSidebarSize = useLayoutStore(state => state.rightSidebarSize);
  const setLeftSidebarSize = useLayoutStore(state => state.setLeftSidebarSize);
  const setRightSidebarSize = useLayoutStore(state => state.setRightSidebarSize);

  const leftPanelVisible = !shouldOverlayLeftSidebar && !isSheetBreakpoint && leftSidebarOpen;
  const rightPanelVisible = !shouldOverlayRightSidebar && !isSheetBreakpoint && rightSidebarOpen;
  const defaultPanelLayout = useMemo(
    () =>
      buildResizablePanelLayout({
        leftPanelVisible,
        rightPanelVisible,
        leftSidebarSize,
        rightSidebarSize,
      }),
    [leftPanelVisible, rightPanelVisible, leftSidebarSize, rightSidebarSize]
  );
  const leftPanelDefaultSize = String(
    defaultPanelLayout["left-sidebar"] ?? SIDEBAR_MIN_SIZE
  );
  const rightPanelDefaultSize = String(
    defaultPanelLayout["right-sidebar"] ?? SIDEBAR_MIN_SIZE
  );
  const mainDefaultSize = String(defaultPanelLayout["main-content"]);

  const handlePanelLayoutChanged = useCallback(
    (layout: ResizablePanelLayout) => {
      const nextLeftSidebarSize = getLeftSidebarSizeFromLayout(layout);
      if (leftPanelVisible && nextLeftSidebarSize !== undefined) {
        setLeftSidebarSize(nextLeftSidebarSize);
      }

      const nextRightSidebarSize = getRightSidebarSizeFromLayout(layout);
      if (rightPanelVisible && nextRightSidebarSize !== undefined) {
        setRightSidebarSize(nextRightSidebarSize);
      }
    },
    [leftPanelVisible, rightPanelVisible, setLeftSidebarSize, setRightSidebarSize]
  );

  // Initialize socket connection for real-time features
  useSocket();

  // Handle real-time permission revocation (zero-trust security)
  useAccessRevocation();

  // X-4: the picker's org groups, the crumb and Account Settings follow org:changed (join, leave, rename, delete),
  // and so does the org this screen belongs to: its banner turns on or off live when it lapses or is paid.
  useOrgRealtime(useSurfaceOrgId());

  // Show live toast popups for new notifications, anywhere in the app
  useNotificationToasts();

  // Show native OS notifications for new notifications when the desktop app is unfocused
  useDesktopNotifications();

  // Keep the native app-icon badge in sync with the unread count (reactive SSOT projection)
  useNativeBadgeSync();

  // iOS In-App Purchase: deliver renewals, Ask to Buy and interrupted purchases to the server
  useAppleTransactionObserver(isAuthenticated);

  // Monitor performance
  usePerformanceMonitor();

  // Initialize iOS keyboard listeners (sets --keyboard-height CSS var)
  useIOSKeyboardInit();

  // Keep tab store in sync for both CenterPanel routes and full-page dashboard routes.
  useTabSync();

  // Clear stale editing sessions on app initialization (defense-in-depth for Capacitor/Electron
  // where the app may have been killed while editing was active and Zustand cached state)
  useEffect(() => {
    useEditingStore.getState().clearAllSessions();
  }, []);

  // Periodic cleanup of stale editing sessions (defense against orphaned sessions
  // from errors, unmount failures, or force-killed streaming)
  useEffect(() => {
    const interval = setInterval(() => {
      useEditingStore.getState().clearStaleSessions();
    }, 60000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!isSheetBreakpoint) {
      setLeftSheetOpen(false);
      setRightSheetOpen(false);
    }
  }, [isSheetBreakpoint, setLeftSheetOpen, setRightSheetOpen]);

  // Reset the transient desktop overlay when the layout is no longer in left-overlay
  // mode (persistent >=1280px, or sheet mode), so re-entering overlay width always
  // starts closed — matching first-load behavior and the sheet reset above.
  useEffect(() => {
    if ((!shouldOverlayLeftSidebar || isSheetBreakpoint) && leftOverlayOpen) {
      setLeftOverlayOpen(false);
    }
  }, [shouldOverlayLeftSidebar, isSheetBreakpoint, leftOverlayOpen, setLeftOverlayOpen]);


  // Handle authentication redirect with Next.js router for faster navigation
  useEffect(() => {
    if (hasHydrated && !isLoading && !isAuthenticated) {
      router.push('/auth/signin');
    }
  }, [hasHydrated, isLoading, isAuthenticated, router]);

  const handleLeftPanelToggle = useCallback(() => {
    dismissKeyboard();
    if (isSheetBreakpoint) {
      const nextOpen = !leftSheetOpen;
      if (nextOpen && rightSheetOpen) {
        setRightSheetOpen(false);
      }
      setLeftSheetOpen(nextOpen);
      return;
    }

    // Left sidebar is in overlay mode (desktop 1024-1279px): exclusive toggle
    if (shouldOverlayLeftSidebar) {
      if (leftOverlayOpen) {
        setLeftOverlayOpen(false);
      } else {
        if (shouldOverlayRightSidebar && rightSidebarOpen) {
          setRightSidebarOpen(false);
        }
        setLeftOverlayOpen(true);
      }
      return;
    }

    // Left sidebar is in persistent mode (desktop >=1280px, or iPad >=1024px)
    toggleLeftSidebar();
  }, [
    isSheetBreakpoint,
    leftSheetOpen,
    rightSheetOpen,
    shouldOverlayLeftSidebar,
    shouldOverlayRightSidebar,
    leftOverlayOpen,
    rightSidebarOpen,
    setLeftSheetOpen,
    setRightSheetOpen,
    setLeftOverlayOpen,
    setRightSidebarOpen,
    toggleLeftSidebar,
  ]);

  const handleRightPanelToggle = useCallback(() => {
    dismissKeyboard();
    if (isSheetBreakpoint) {
      const nextOpen = !rightSheetOpen;
      if (nextOpen && leftSheetOpen) {
        setLeftSheetOpen(false);
      }
      setRightSheetOpen(nextOpen);
      return;
    }

    // Right sidebar is in overlay mode (desktop 1024-1279px): exclusive toggle
    if (shouldOverlayRightSidebar) {
      if (rightSidebarOpen) {
        setRightSidebarOpen(false);
      } else {
        // Only close left sidebar if left is also in overlay mode
        if (shouldOverlayLeftSidebar && leftOverlayOpen) {
          setLeftOverlayOpen(false);
        }
        setRightSidebarOpen(true);
      }
      return;
    }

    // Right sidebar is in persistent mode (>=1280px, or iPad >=1024px)
    toggleRightSidebar();
  }, [
    isSheetBreakpoint,
    leftSheetOpen,
    rightSheetOpen,
    shouldOverlayLeftSidebar,
    shouldOverlayRightSidebar,
    leftOverlayOpen,
    rightSidebarOpen,
    setLeftSheetOpen,
    setRightSheetOpen,
    setLeftOverlayOpen,
    setRightSidebarOpen,
    toggleRightSidebar,
  ]);

  /**
   * Bring the assistant into view for a voice call — OPEN-ONLY.
   *
   * NOT `handleRightPanelToggle`. That one closes an open sidebar, and the nav
   * trigger's second job is being the way BACK to a minimized call: a toggle
   * there means pressing the live indicator hides the call you pressed it to
   * see. The breakpoint reasoning is the same and lives in `decideReveal`,
   * where it can be tested at every breakpoint without a viewport.
   */
  const handleRevealAssistant = useCallback(
    (surface: VoiceSurface) => {
      const writes = decideReveal({
        surface,
        isSheetBreakpoint,
        shouldOverlayRightSidebar,
        shouldOverlayLeftSidebar,
        rightSheetOpen,
        leftSheetOpen,
        rightSidebarOpen,
        leftOverlayOpen,
      });

      if (writes.leftSheetOpen !== undefined) setLeftSheetOpen(writes.leftSheetOpen);
      if (writes.rightSheetOpen !== undefined) setRightSheetOpen(writes.rightSheetOpen);
      if (writes.leftOverlayOpen !== undefined) setLeftOverlayOpen(writes.leftOverlayOpen);
      if (writes.rightSidebarOpen !== undefined) setRightSidebarOpen(writes.rightSidebarOpen);
      // Voice is a mode on the CHAT surface, so revealing a call means the chat
      // tab, not whichever tab the sidebar was left on.
      if (writes.showChatTab) setRightSidebarPageTab('chat');
    },
    [
      isSheetBreakpoint,
      shouldOverlayRightSidebar,
      shouldOverlayLeftSidebar,
      rightSheetOpen,
      leftSheetOpen,
      rightSidebarOpen,
      leftOverlayOpen,
      setLeftSheetOpen,
      setRightSheetOpen,
      setLeftOverlayOpen,
      setRightSidebarOpen,
      setRightSidebarPageTab,
    ],
  );

  // Dismiss keyboard when tapping outside editable content (iOS Capacitor fix)
  // iOS contenteditable elements don't automatically blur on outside taps like regular inputs
  const handleLayoutClick = useCallback((e: React.MouseEvent) => {
    const target = e.target as HTMLElement;

    // Don't dismiss if clicking inside editable content
    const isInsideEditable =
      target.closest('.ProseMirror') !== null ||           // TipTap editor
      target.closest('input') !== null ||                  // Input fields
      target.closest('textarea') !== null ||               // Textareas
      target.closest('[contenteditable="true"]') !== null; // Other contenteditable

    if (!isInsideEditable) {
      dismissKeyboard();
    }
  }, []);

  // Optimize loading checks - show UI earlier for better perceived performance.
  // Gated on shouldShowAuthLoadingScreen (not a raw isLoading check) so a routine
  // background loadSession() recheck of an ALREADY-authenticated session doesn't
  // unmount this entire subtree — GlobalChatProvider included — down to a spinner.
  if (
    shouldShowAuthLoadingScreen({
      isLoading,
      hasHydrated,
      isAuthenticated,
      hasConfirmedAuthThisMount: hasConfirmedAuthRef.current,
    })
  ) {
    showedBootScreenRef.current = true;
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          <span className="text-sm text-muted-foreground">Loading...</span>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    // Show loading state while redirect happens
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          <span className="text-sm text-muted-foreground">Redirecting...</span>
        </div>
      </div>
    );
  }

  return (
    <NavigationProvider>
      {/*
        THE app-wide voice session. Mounted HERE — above the panel group, not
        inside RightPanel — because `rightPanelVisible && …` below unmounts the
        right sidebar outright when it closes, and a session owned by the panel
        would hang up the user's call every time they collapsed it. Voice is a
        transport onto a conversation, not a property of a panel; the sidebar is
        its home, not its owner.

        Outside GlobalChatProvider rather than inside it: this provider consumes
        nothing from it, and a session that cannot be interrupted by anything
        below it is the whole point.
      */}
      <VoiceSessionProvider>
      <GlobalChatProvider>
        {/*
          Renders nothing. It keeps a live call's sense of place current as the
          user navigates (WITHOUT rebinding), and applies the agent switcher's
          rebind once the new agent's conversation resolves. Mounted here, above
          every panel, for the same reason the session itself is: both jobs
          outlive the sidebar, which is unmounted whenever it is collapsed.
          Inside GlobalChatProvider because the binding it computes reads the
          global conversation from it.
        */}
        <VoiceSessionBridge />
        {/* A Global Assistant agent message's deep link (SLP-2.1): load that conversation, reveal the assistant. */}
        <Suspense fallback={null}>
          <GlobalConversationDeepLink onReveal={() => handleRevealAssistant('sidebar')} />
        </Suspense>
        <div
          className={`${showedBootScreenRef.current ? "app-shell-enter " : ""}flex flex-col overflow-hidden bg-gradient-to-br from-background via-background to-muted/10`}
          style={{ height: 'var(--app-height, 100dvh)' }}
          onClick={handleLayoutClick}
        >
          <TopBar
            onToggleLeftPanel={handleLeftPanelToggle}
            onToggleRightPanel={handleRightPanelToggle}
            onRevealAssistant={handleRevealAssistant}
          />

          {/* TabBar: auto-hides when <=1 tab, accordion from TopBar */}
          <TabBar />

          <ResizablePanelGroup
            id="pagespace-layout"
            defaultLayout={defaultPanelLayout}
            onLayoutChanged={handlePanelLayoutChanged}
            className="relative flex-1 min-h-0 overflow-hidden"
          >
            {leftPanelVisible && (
              <>
                <ResizablePanel
                  id="left-sidebar"
                  defaultSize={leftPanelDefaultSize}
                  minSize={String(SIDEBAR_MIN_SIZE)}
                  maxSize={String(LEFT_SIDEBAR_MAX_SIZE)}
                  className="pt-4 overflow-hidden"
                >
                  <div className={panelContainerClassName}>
                    <MemoizedSidebar className="h-full w-full" />
                  </div>
                </ResizablePanel>
                <ResizableHandle />
              </>
            )}
            <ResizablePanel
              id="main-content"
              defaultSize={mainDefaultSize}
              minSize={String(MAIN_MIN_SIZE)}
            >
              <div className={panelContainerClassName}>
                <main className="relative flex min-h-0 min-w-0 h-full flex-col overflow-hidden">
                  <AnimatePresence>
                    {shouldOverlayLeftSidebar && !isSheetBreakpoint && leftOverlayOpen && (
                      <motion.div
                        key="left-sidebar"
                        initial={{ x: -320, opacity: 0, scale: 0.98 }}
                        animate={{ x: 0, opacity: 1, scale: 1 }}
                        exit={{ x: -320, opacity: 0, scale: 0.98 }}
                        transition={{
                          type: "spring",
                          stiffness: 300,
                          damping: 30,
                          mass: 0.8
                        }}
                        className="absolute inset-y-0 left-0 z-40 flex h-full max-w-full"
                      >
                        <div className="h-full w-[min(22rem,90vw)] max-w-sm">
                          <MemoizedSidebar variant="overlay" className="h-full w-full" />
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  {/* SEAT-9: the lapse banner on every org surface (org pages, open org drives) */}
                  <OrgSurfaceBanner />
                  {children ? (
                    <div className="flex flex-1 flex-col min-h-0 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
                      {children}
                    </div>
                  ) : (
                    <CenterPanel />
                  )}
                  <AnimatePresence>
                    {shouldOverlayRightSidebar && !isSheetBreakpoint && rightSidebarOpen && (
                      <motion.div
                        key="right-sidebar"
                        initial={{ x: 320, opacity: 0, scale: 0.98 }}
                        animate={{ x: 0, opacity: 1, scale: 1 }}
                        exit={{ x: 320, opacity: 0, scale: 0.98 }}
                        transition={{
                          type: "spring",
                          stiffness: 300,
                          damping: 30,
                          mass: 0.8
                        }}
                        className="absolute inset-y-0 right-0 z-40 flex h-full max-w-full"
                      >
                        <div className="h-full w-[min(22rem,90vw)] max-w-sm">
                          <RightPanel variant="overlay" className="h-full w-full" />
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  <AnimatePresence>
                    {!isSheetBreakpoint && (
                      (shouldOverlayLeftSidebar && leftOverlayOpen) ||
                      (shouldOverlayRightSidebar && rightSidebarOpen)
                    ) && (
                      <motion.button
                        key="panel-overlay"
                        type="button"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="absolute inset-0 z-30 bg-black/50 backdrop-blur-sm"
                        aria-label="Close side panels"
                        onClick={() => {
                          if (shouldOverlayLeftSidebar && leftOverlayOpen) {
                            setLeftOverlayOpen(false);
                          }
                          if (shouldOverlayRightSidebar && rightSidebarOpen) {
                            setRightSidebarOpen(false);
                          }
                        }}
                      />
                    )}
                  </AnimatePresence>
                </main>
              </div>
            </ResizablePanel>
            {rightPanelVisible && (
              <>
                <ResizableHandle />
                <ResizablePanel
                  id="right-sidebar"
                  defaultSize={rightPanelDefaultSize}
                  minSize={String(SIDEBAR_MIN_SIZE)}
                  maxSize={String(RIGHT_SIDEBAR_MAX_SIZE)}
                  className="pt-4 overflow-hidden"
                >
                  <div className={panelContainerClassName}>
                    <RightPanel className="h-full w-full" />
                  </div>
                </ResizablePanel>
              </>
            )}
          </ResizablePanelGroup>

          <DebugPanel />
          {/* D-OW-45: one prompt for every org sign-in denial the fetch layer reports. */}
          <OrgReauthenticationPrompt />
        </div>

        {isSheetBreakpoint && (
        <>
          <Sheet
            open={leftSheetOpen}
            onOpenChange={(open) => {
              setLeftSheetOpen(open);
              if (open) {
                setRightSheetOpen(false);
              }
            }}
          >
            <SheetContent
              side="left"
              className="w-full max-w-[22rem] border-r p-0 outline-none sm:max-w-sm"
              tabIndex={-1}
              onOpenAutoFocus={focusSheetContainer}
            >
              <SheetHeader className="sr-only">
                <SheetTitle>Navigation menu</SheetTitle>
                <SheetDescription>Browse spaces and files</SheetDescription>
              </SheetHeader>
              <MemoizedSidebar variant="overlay" className="h-full w-full" />
            </SheetContent>
          </Sheet>

          <Sheet
            open={rightSheetOpen}
            onOpenChange={(open) => {
              setRightSheetOpen(open);
              if (open) {
                setLeftSheetOpen(false);
              }
            }}
          >
            <SheetContent
              side="right"
              className="w-full max-w-[22rem] border-l p-0 outline-none sm:max-w-sm"
              tabIndex={-1}
              onOpenAutoFocus={focusSheetContainer}
            >
              <SheetHeader className="sr-only">
                <SheetTitle>Global Assistant panel</SheetTitle>
                <SheetDescription>Chat with the global assistant</SheetDescription>
              </SheetHeader>
              <RightPanel variant="overlay" className="h-full w-full" />
            </SheetContent>
          </Sheet>
        </>
        )}
      </GlobalChatProvider>
      </VoiceSessionProvider>
    </NavigationProvider>
  );
}

// Export Layout without memo to allow real-time updates from GlobalChatContext
// The selective Zustand subscriptions (lines 38-43) already prevent unnecessary re-renders
export default Layout;
