'use client';

import useSWR from 'swr';
import { DesktopPairingScreen } from '@pagespace/lib/env-bridge/desktop-pairing-screen';
import type { Drive } from '@pagespace/lib/types';
import { fetchJSON, post } from '@/imago/retained/lib/auth/auth-fetch';

const pairingRequest = (body: Record<string, string>, signal: AbortSignal) =>
  post('/api/env-bridge/desktop-pairing', body, { signal });
const getDesktopClient = () => window.electron;

export function ComputerPairingSettings() {
  const { data = [], error, isLoading, mutate } = useSWR('/api/drives', fetchJSON<Drive[]>);
  return (
    <DesktopPairingScreen surface="imago" accountHref="/imago/account/account" drives={data} driveError={Boolean(error)}
      loading={isLoading} reloadDrives={() => void mutate()} getDesktopClient={getDesktopClient}
      post={pairingRequest} />
  );
}
