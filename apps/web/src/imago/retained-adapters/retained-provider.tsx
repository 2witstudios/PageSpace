'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useThemePreference } from '@/imago/lib/theme/theme-provider';
import { TooltipProvider } from '@/components/ui/tooltip';
import ConsentProvider from '@/components/providers/ConsentProvider';
import { Toaster } from '@/imago/retained/components/ui/sonner';
import QuickCreatePalette from '@/imago/retained/components/create/QuickCreatePalette';
import { DerivedStreamingRegistrations } from '@/imago/retained/components/ai/shared/DerivedStreamingRegistrations';
import { StreamingBridge } from './streaming-bridge';
import { SessionDirectoryListener } from '@/imago/retained/lib/realtime/session-directory-listener';
import { WorkspaceNodesListener } from '@/imago/retained/lib/realtime/workspace-nodes-listener';
import { VoiceSessionProvider } from '@/contexts/VoiceSessionContext';
import { VoiceSessionBridge } from '@/imago/retained/components/ai/voice/realtime';
import { ChatAttachmentsProvider } from './chat-attachments';
import { useDriveStore } from '@/hooks/useDrive';
import { useParams } from '@/imago/routing/navigation';
import { useAuth } from '@/imago/retained/hooks/useAuth';
import { DesktopMcpSync } from '@/imago/lib/native/desktop/desktop-mcp';
import { DesktopNotifications } from '@/imago/lib/native/desktop/desktop-notifications';
import { useUnsavedPagesWarning } from '@/imago/ui/frame/unsaved-warning/use-unsaved-warning';
import { NotificationToasts } from '@/imago/ui/frame/notification-toasts/notification-toasts';
import { useAppleTransactionObserver } from '@/imago/retained/hooks/useAppleTransactionObserver';

/** Retained feature providers only: never the classic Layout or global chat. */
export function RetainedProvider({ children, homeDriveId }: { children: ReactNode; homeDriveId?: string | null }) {
  const { user, isLoading: authLoading, isAuthenticated } = useAuth();
  const userId = user?.id;
  // iOS In-App Purchase: deliver renewals, Ask to Buy approvals, interrupted purchases and
  // refunds to the server while the viewer is in Imago (classic mounts the same in Layout).
  useAppleTransactionObserver(isAuthenticated);
  useUnsavedPagesWarning();
  const params = useParams<{ driveId?: string }>();
  useEffect(() => {
    if (!userId || authLoading) return;
    // The classic layout populated this shared roster; retained permission and
    // destination controls need the same authorized source inside Imago.
    void useDriveStore.getState().fetchDrives(false, true);
  }, [userId, authLoading]);
  useEffect(() => {
    useDriveStore.getState().setCurrentDrive(params.driveId ?? null);
  }, [params.driveId]);
  const { preference } = useThemePreference();
  const [systemDark, setSystemDark] = useState(false);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const dark = preference === 'dark' || (preference === 'system' && systemDark);
  return (
    <TooltipProvider><VoiceSessionProvider><ChatAttachmentsProvider>
      {children}
      <VoiceSessionBridge />
      <SessionDirectoryListener />
      <WorkspaceNodesListener />
      <DerivedStreamingRegistrations />
      <StreamingBridge />
      <DesktopMcpSync />
      <DesktopNotifications />
      <NotificationToasts />
      <div id="retained-portals" className={`retained-ui${dark ? ' dark' : ''}`}>
        <QuickCreatePalette homeDriveId={homeDriveId} />
        <Toaster />
        {/* Asks before any usage analytics is sent, as classic's root layout does. */}
        <ConsentProvider />
      </div>
    </ChatAttachmentsProvider></VoiceSessionProvider></TooltipProvider>
  );
}

export function RetainedSurface({ children, fill = true, className }: { children: ReactNode; fill?: boolean; className?: string }) {
  const { preference } = useThemePreference();
  const [systemDark, setSystemDark] = useState(false);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const dark = preference === 'dark' || (preference === 'system' && systemDark);
  return <div className={`retained-ui${dark ? ' dark' : ''}${className ? ` ${className}` : ''}`} style={{ height: fill ? '100%' : undefined, minHeight: 0, overflow: fill ? 'auto' : undefined }}>{children}</div>;
}
