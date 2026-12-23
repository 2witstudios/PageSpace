'use client';

import { useEffect } from 'react';
import { useSWRConfig } from 'swr';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import { useDriveStore } from '@/hooks/useDrive';
import { DRIVES } from './drives';

/** The drive events the realtime server sends to each viewer's own drives room (user:<id>:drives). */
const DRIVE_EVENTS = [
  'drive:created',
  'drive:updated',
  'drive:deleted',
  'drive:member_added',
  'drive:member_role_changed',
  'drive:member_removed',
] as const;

/** command/workflow changes ride drive:updated too, but leave the drive list as it was. */
const changesDriveList = (payload: unknown): boolean =>
  !(typeof payload === 'object' && payload !== null && 'resourceType' in payload && payload.resourceType !== undefined);

/** Events come in bursts (a visibility change sends one per membership, then the update). */
const STORE_REFETCH_MS = 500;

/**
 * Keeps both drive lists current: a rename, a new image or color, or a drive
 * gained or lost elsewhere refetches the shell's own list (the spine tile) and
 * the drive store, which the switcher dialog and the retained screens read and
 * which would otherwise serve its cached list for minutes. A store nothing has
 * loaded yet is left to load when it is first needed.
 */
export function useLiveDrives(): void {
  const socket = useSocketStore((state) => state.socket);
  const { mutate } = useSWRConfig();
  useEffect(() => {
    if (!socket) return;
    let storeRefetch: ReturnType<typeof setTimeout> | undefined;
    const refresh = (payload: unknown) => {
      if (!changesDriveList(payload)) return;
      void mutate(DRIVES);
      clearTimeout(storeRefetch);
      storeRefetch = setTimeout(() => {
        const { drives, lastFetched, fetchDrives } = useDriveStore.getState();
        // Trashed drives only where they already are (the trash screen loads them): not every reader drops them.
        if (lastFetched > 0) void fetchDrives(drives.some((drive) => drive.isTrashed), true);
      }, STORE_REFETCH_MS);
    };
    for (const event of DRIVE_EVENTS) socket.on(event, refresh);
    return () => {
      clearTimeout(storeRefetch);
      for (const event of DRIVE_EVENTS) socket.off(event, refresh);
    };
  }, [socket, mutate]);
}
