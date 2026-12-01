"use client";

import { Suspense } from "react";
import { usePathname } from "next/navigation";
import Layout from "@/components/layout/Layout";
import { PushNotificationManager } from "@/components/PushNotificationManager";
import { PushActionHandler } from "@/components/PushActionHandler";
import { MessageDeepLinkScroller } from "@/components/notifications/MessageDeepLinkScroller";
import QuickCreatePalette from "@/components/create/QuickCreatePalette";
import { OnboardingGate } from "@/components/onboarding/OnboardingGate";
import { useHotkeyPreferences } from "@/hooks/useHotkeyPreferences";
import { useDesktopExchangeHandler } from "@/hooks/useDesktopExchangeHandler";

// Routes that render full-page content instead of CenterPanel
const FULL_PAGE_ROUTES = [
  '/dashboard/activity',
  '/dashboard/agents',
  '/dashboard/calendar',
  '/dashboard/channels',
  '/dashboard/connections',
  '/dashboard/dms',
  '/dashboard/drives',
  '/dashboard/storage',
  '/dashboard/tasks',
  '/dashboard/trash',
];

export default function DashboardLayoutClient({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  useHotkeyPreferences();
  useDesktopExchangeHandler();

  // Check if current route should render its children directly
  // Also match /dashboard/[driveId]/activity pattern
  const isFullPageRoute = FULL_PAGE_ROUTES.some(route =>
    pathname === route || pathname?.startsWith(route + '/')
  ) || pathname?.match(/^\/dashboard\/[^/]+\/(activity|agents|calendar|channels|files|tasks|trash|settings|members|workflows)/);


  return (
    <>
      <PushNotificationManager />
      <PushActionHandler />
      <Suspense fallback={null}>
        <MessageDeepLinkScroller />
      </Suspense>
      <QuickCreatePalette />
      <OnboardingGate />
      {isFullPageRoute ? <Layout>{children}</Layout> : <Layout />}
    </>
  );
}
