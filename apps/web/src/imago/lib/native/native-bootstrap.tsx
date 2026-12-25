'use client';

import type { ReactNode } from 'react';
import { PushNotificationManager } from './push/push-registration';
import { PushTapHandler } from './push/push-taps';
import { ReturnAfterSignIn } from './desktop/return-after-sign-in';
import { useNativeBadgeSync } from './badge/use-native-badge-sync';
import { useTapOutsideClosesKeyboard } from './tap-outside';

/**
 * The native app's wiring that needs a signed-in viewer, which classic mounts from its Layout
 * (useNativeBadgeSync) and DashboardLayoutClient (PushNotificationManager, PushActionHandler).
 * Each of those does nothing outside the Capacitor shell. ReturnAfterSignIn is the desktop app's. The root layout has what needs no viewer:
 * tapped links (DeepLinkHandler), so the not-found page opens them too, and the pre-paint stamps
 * (data-pointer, capacitor-ios). The keyboard is read on demand (keyboard-state), and a tap outside a field closes it (tap-outside). The Apple in-app purchase observer is not here: Imago's billing owns it.
 */
export function NativeBootstrap({ accountId, children }: { readonly accountId: string; readonly children: ReactNode }) {
  useNativeBadgeSync();
  useTapOutsideClosesKeyboard();
  return (
    <>
      {children}
      <PushNotificationManager />
      <PushTapHandler />
      <ReturnAfterSignIn accountId={accountId} />
    </>
  );
}
