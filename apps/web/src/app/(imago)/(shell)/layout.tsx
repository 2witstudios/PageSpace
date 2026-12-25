import type { ReactNode } from 'react';
import { cookies, headers } from 'next/headers';
import { getHomeDrive, listAccessibleDrives } from '@pagespace/lib/services/drive-service';
import { FirstPaint } from '@/imago/ui/frame/viewport/first-paint';
import { servedTier, TIER_COOKIE_NAME } from '@/imago/ui/frame/viewport/served-tier';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { NativeBootstrap } from '@/imago/lib/native/native-bootstrap';
import { ReloadForNewPerson } from '@/imago/lib/auth/reload-for-new-person';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import type { DriveSummary } from '@/imago/ui/frame/drives/drives';
import { RetainedProvider } from '@/imago/retained-adapters/retained-provider';
import { Shell } from '@/imago/ui/frame/shell/shell';

/**
 * Every stage, drive-scoped or user-level, shares this one layout, so moving
 * between them (a drive switch included) re-renders only the page below it:
 * the rail, the panes and the chat stay mounted. There is deliberately no
 * loading.tsx here or above: a fallback above the shell could only blank it.
 * The Home drive is where the rail links from the stages that name no drive;
 * the drive list is the one apps/web's GET /api/drives answers with, so the
 * first paint already names the drive and knows one the viewer cannot open.
 * The frame is drawn for the frame this browser last had (or its user agent's), so
 * a phone is never served the desktop frame.
 *
 * One SWR cache and one realtime socket for the whole app: getViewer() has
 * answered, so the tab is signed in when the socket connects, and the socket
 * fetches its token through the API client.
 */
export default async function ShellLayout({ children }: Readonly<{ children: ReactNode }>) {
  const viewer = await getViewer();
  const [jar, requestHeaders, home, drives] = await Promise.all([
    cookies(),
    headers(),
    getHomeDrive(viewer.userId),
    listAccessibleDrives(viewer.actor),
  ]);
  const initialDrives: DriveSummary[] = drives.map(({ id, name, kind, avatarUrl, color, orgId }) => ({ id, name, kind, avatarUrl, color, orgId }));
  return (
    <ImagoSWRProvider>
      <ReloadForNewPerson viewerId={viewer.userId}>
        <RealtimeProvider>
          {/* The native app's push and app badge (classic's layouts). The root layout opens tapped links. */}
          <NativeBootstrap accountId={viewer.userId}>
            <RetainedProvider homeDriveId={home?.id ?? null}>
              <FirstPaint tier={servedTier(jar.get(TIER_COOKIE_NAME)?.value, requestHeaders.get('user-agent'))}>
                <Shell homeDriveId={home?.id ?? null} initialDrives={initialDrives}>{children}</Shell>
              </FirstPaint>
            </RetainedProvider>
          </NativeBootstrap>
        </RealtimeProvider>
      </ReloadForNewPerson>
    </ImagoSWRProvider>
  );
}
