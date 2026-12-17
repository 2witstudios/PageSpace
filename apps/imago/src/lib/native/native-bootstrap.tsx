'use client';

import type { ReactNode } from 'react';
import { PushNotificationManager } from './push/push-registration';
import { PushTapHandler } from './push/push-taps';
import { DeepLinkHandler } from './deep-links/deep-link-handler';
import { useNativeBadgeSync } from './badge/use-native-badge-sync';

/**
 * The native app's wiring that classic mounts from its root layout (DeepLinkHandler), Layout
 * (useNativeBadgeSync) and DashboardLayoutClient (PushNotificationManager, PushActionHandler).
 * Each piece does nothing outside the Capacitor shell. The pre-paint stamps (data-pointer,
 * capacitor-ios) are the root layout's first script; the keyboard is read on demand
 * (keyboard-state). The Apple in-app purchase observer is not here: Imago's billing owns it.
 */
export function NativeBootstrap({ children }: { readonly children: ReactNode }) {
  useNativeBadgeSync();
  return (
    <>
      {children}
      <PushNotificationManager />
      <PushTapHandler />
      <DeepLinkHandler />
    </>
  );
}
