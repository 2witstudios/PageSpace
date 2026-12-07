'use client';

import Link from 'next/link';
import useSWR from 'swr';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DesktopPairingScreen } from '@pagespace/lib/env-bridge/desktop-pairing-screen';
import { fetchJSON, post } from '@/lib/auth/auth-fetch';
import type { Drive } from '@pagespace/lib/types';

const pairingRequest = (body: Record<string, string>, signal: AbortSignal) =>
  post('/api/env-bridge/desktop-pairing', body, { signal });
const getDesktopClient = () => window.electron;

export default function ConnectComputerPage() {
  const { data = [], error, isLoading, mutate } = useSWR('/api/drives', fetchJSON<Drive[]>);
  return (
    <div className="mx-auto max-w-xl space-y-5 px-6 py-10">
      <Button variant="ghost" asChild><Link href="/settings/local-envs">Back to Local environments</Link></Button>
      <Card>
        <CardHeader>
          <CardTitle>Connect this computer</CardTitle>
          <CardDescription>Being signed in to PageSpace is all it takes. Choose the project folder and the access level in PageSpace Desktop on Windows or macOS 15.4 or later.</CardDescription>
        </CardHeader>
        <CardContent>
          <DesktopPairingScreen surface="classic" accountHref="/settings/account" drives={data} driveError={Boolean(error)}
            loading={isLoading} reloadDrives={() => void mutate()} getDesktopClient={getDesktopClient}
            post={pairingRequest} />
        </CardContent>
      </Card>
    </div>
  );
}
