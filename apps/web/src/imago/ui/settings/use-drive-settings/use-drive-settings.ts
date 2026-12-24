'use client';

// Reads the drive and the viewer's Imago access from apps/web into the shared SWR cache.
//
// Writes use the session and CSRF-aware Imago client and return the server's refusal.
// Appearance reads back the saved mark; the Imago access toggle rolls back on refusal.

import { useCallback } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import { DRIVES } from '../../frame/drives/drives';
import type { MarkColor } from '@pagespace/lib/avatars/avatar-core';
import {
  driveActions,
  driveAvatarEndpoint,
  driveEndpoint,
  driveOf,
  imagoAccessEndpoint,
  imagoAccessOf,
  type DriveActions,
  type DriveSettings,
  type ImagoAccess,
} from '../settings-model/settings-model';
import { isAssistantLocationKey } from '@/hooks/useAssistantSpendDrive';

export type WriteResult = { readonly ok: true } | { readonly ok: false; readonly refusal: string };

const OFFLINE = 'Could not reach PageSpace';

const refusalOf = (error: unknown): string => (error instanceof ApiError ? error.message : OFFLINE);

type DriveSettingsData = {
  readonly drive: DriveSettings | undefined;
  readonly actions: DriveActions | null;
  /** Undefined while loading, and when the viewer may not manage it (no request is made). */
  readonly access: ImagoAccess | undefined;
  readonly accessError: unknown;
  readonly retryAccess: () => void;
  readonly setImagoAccess: (enabled: boolean) => Promise<WriteResult>;
  readonly uploadAvatar: (file: File) => Promise<WriteResult>;
  readonly removeAvatar: () => Promise<WriteResult>;
  readonly setColor: (color: MarkColor | null) => Promise<WriteResult>;
};

export function useDriveSettings(driveId: string): DriveSettingsData {
  const client = useApiClient();
  const { mutate: mutateKey } = useSWRConfig();
  const driveKey = driveEndpoint(driveId);
  const accessKey = imagoAccessEndpoint(driveId);

  const driveQuery = useSWR<unknown>(driveKey);
  const drive = driveQuery.data === undefined ? undefined : driveOf(driveQuery.data) ?? undefined;
  const actions = drive === undefined ? null : driveActions(drive);
  // The route answers 403 to anyone who may not manage it: only they ask.
  const accessQuery = useSWR<unknown>(actions?.imagoAccess === true ? accessKey : null);

  const { mutate: mutateDrive } = driveQuery;
  const { mutate: mutateAccess } = accessQuery;

  const setImagoAccess = useCallback(
    async (enabled: boolean): Promise<WriteResult> => {
      try {
        await mutateAccess(() => client.apiFetch<unknown>(accessKey, { method: 'PUT', json: { enabled } }), {
          optimisticData: (current: unknown) =>
            typeof current === 'object' && current !== null ? { ...current, enabled } : { enabled },
          rollbackOnError: true,
          populateCache: true,
          revalidate: false,
        });
        // An open composer names who pays for this drive, which counts for the assistant only while it may work here.
        void mutateKey(isAssistantLocationKey);
        return { ok: true };
      } catch (error) {
        return { ok: false, refusal: refusalOf(error) };
      }
    },
    [accessKey, client, mutateAccess, mutateKey],
  );

  // The drive's image and color: sent, then the server's answer is read back
  // here and in the drive list, so every tile drawn from it follows.
  const appearanceWrite = useCallback(
    async (send: () => Promise<unknown>): Promise<WriteResult> => {
      let result: WriteResult = { ok: true };
      try {
        await send();
      } catch (error) {
        result = { ok: false, refusal: refusalOf(error) };
      }
      await Promise.all([mutateDrive(), mutateKey(DRIVES)]);
      return result;
    },
    [mutateDrive, mutateKey],
  );

  const uploadAvatar = useCallback(
    (file: File): Promise<WriteResult> => {
      const form = new FormData();
      form.append('file', file);
      return appearanceWrite(() => client.apiFetch(driveAvatarEndpoint(driveId), { method: 'POST', form }));
    },
    [appearanceWrite, client, driveId],
  );

  const removeAvatar = useCallback(
    (): Promise<WriteResult> => appearanceWrite(() => client.apiFetch(driveAvatarEndpoint(driveId), { method: 'DELETE' })),
    [appearanceWrite, client, driveId],
  );

  const setColor = useCallback(
    (color: MarkColor | null): Promise<WriteResult> =>
      appearanceWrite(() => client.apiFetch(driveKey, { method: 'PATCH', json: { color } })),
    [appearanceWrite, client, driveKey],
  );

  const retryAccess = useCallback(() => void mutateAccess(), [mutateAccess]);

  return {
    drive,
    actions,
    access: accessQuery.data === undefined ? undefined : imagoAccessOf(accessQuery.data) ?? undefined,
    accessError: accessQuery.error as unknown,
    retryAccess,
    setImagoAccess,
    uploadAvatar,
    removeAvatar,
    setColor,
  };
}
