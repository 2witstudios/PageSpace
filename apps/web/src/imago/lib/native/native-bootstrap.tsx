'use client';

import type { ReactNode } from 'react';
import { PushNotificationManager } from './push/push-registration';
import { PushTapHandler } from './push/push-taps';
import { useNativeBadgeSync } from './badge/use-native-badge-sync';

/**
 * The native app's wiring that needs a signed-in viewer, which classic mounts from its Layout
 * (useNativeBadgeSync) and DashboardLayoutClient (PushNotificationManager, PushActionHandler).
 * Each piece does nothing outside the Capacitor shell. The root layout has what needs no viewer:
 * tapped links (DeepLinkHandler), so the not-found page opens them too, and the pre-paint stamps
 * (data-pointer, capacitor-ios). The keyboard is read on demand (keyboard-state). The Apple in-app purchase observer is not here: Imago's billing owns it.
 */
export function NativeBootstrap({ children }: { readonly children: ReactNode }) {
  useNativeBadgeSync();
  return (
    <>
      {children}
      <PushNotificationManager />
      <PushTapHandler />
    </>
  );
}
