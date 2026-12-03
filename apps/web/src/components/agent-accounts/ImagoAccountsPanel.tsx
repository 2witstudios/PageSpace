'use client';

import Link from 'next/link';
import useSWR from 'swr';
import type { SafeAccount } from '@pagespace/lib/agent-accounts/to-safe-account';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

type Inventory = { configured: boolean; accounts: Pick<SafeAccount, 'id' | 'name' | 'ownerKind' | 'allowedOrigins'>[] };

async function fetchInventory(url: string): Promise<Inventory> {
  const response = await fetchWithAuth(url);
  if (response.status === 403) throw new Error('You don’t have access to these credentials.');
  if (!response.ok) throw new Error('Credentials could not be loaded.');
  return response.json();
}

export function ImagoAccountsPanel({ pageId }: { readonly pageId: string }) {
  const { data, error, isLoading } = useSWR<Inventory, Error>(
    `/api/agents/${encodeURIComponent(pageId)}/accounts/available`,
    fetchInventory,
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>Credentials</CardTitle>
        <CardDescription>Imago automatically uses eligible credentials from your account, subject to their approval settings.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button variant="outline" size="sm" asChild>
          <Link href="/settings/agent-accounts">Manage credentials</Link>
        </Button>
        {error ? (
          <p role="alert" className="text-sm text-destructive">{error.message}</p>
        ) : isLoading ? (
          <p role="status" className="text-sm text-muted-foreground">Loading credentials…</p>
        ) : data?.configured === false ? (
          <p className="text-sm text-muted-foreground">Agent accounts are unavailable on this deployment.</p>
        ) : data?.accounts.length ? (
          <ul className="divide-y rounded-md border" aria-label="Available credentials">
            {data.accounts.map((account) => (
              <li key={account.id} className="break-words p-3 text-sm">
                <p className="font-medium">{account.name}</p>
                {account.ownerKind === 'agent_page' && <p className="text-xs text-muted-foreground">Owned by this page</p>}
                <p className="text-xs text-muted-foreground">
                  {account.allowedOrigins.map((origin) => origin.replace(/^https:\/\/(.+?)(?::443)?$/, '$1')).join(', ')}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No credentials available to Imago yet.</p>
        )}
      </CardContent>
    </Card>
  );
}
