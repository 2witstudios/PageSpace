'use client';

import useSWR from 'swr';
import type { SafeAccount } from '@pagespace/lib/agent-accounts/to-safe-account';
import { signInOrigin } from '@/lib/auth/sign-in-url';
import { fetchWithAuth } from '@/retained/lib/auth/auth-fetch';
import { SettingsGroup, SettingsRow, SettingsSection } from '@/ui/settings/settings-screen/settings-screen';

type ImagoAccount = Pick<SafeAccount, 'id' | 'name' | 'ownerKind' | 'allowedOrigins'>;
type Inventory = { configured: boolean; accounts: ImagoAccount[] };

async function loadInventory(url: string): Promise<Inventory> {
  const response = await fetchWithAuth(url);
  if (response.status === 403) throw new Error('You don’t have access to these credentials.');
  if (!response.ok) throw new Error('Credentials could not be loaded.');
  return response.json();
}

export function ImagoAccounts({ pageId }: { readonly pageId: string }) {
  const { data, error, isLoading } = useSWR<Inventory, Error>(
    `/api/agents/${encodeURIComponent(pageId)}/accounts/available`,
    loadInventory,
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <SettingsSection
        title="Credentials"
        description="Imago automatically uses eligible credentials from your account, subject to their approval settings."
      >
        {/* Classic serves this route outside Imago's Next.js base path. */}
        <a
          className="self-start rounded-sm text-sm font-medium text-ink underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4"
          href={`${signInOrigin('')}/settings/agent-accounts`}
        >
          Manage credentials
        </a>
        {error ? (
          <p role="alert" className="text-sm text-status-danger">{error.message}</p>
        ) : isLoading ? (
          <p role="status" className="text-sm text-ink-muted">Loading credentials…</p>
        ) : data?.configured === false ? (
          <p className="text-sm text-ink-muted">Agent accounts are unavailable on this deployment.</p>
        ) : data?.accounts.length ? (
          <SettingsGroup label="Available credentials">
            {data.accounts.map((account) => (
              <SettingsRow
                key={account.id}
                label={<span className="break-words">{account.name}</span>}
                hint={
                  <span className="break-words">
                    {account.allowedOrigins.map((origin) => origin.replace(/^https:\/\/(.+?)(?::443)?$/, '$1')).join(', ')}
                  </span>
                }
              >
                {account.ownerKind === 'agent_page' && <span className="text-right text-xs text-ink-muted">Owned by this page</span>}
              </SettingsRow>
            ))}
          </SettingsGroup>
        ) : (
          <p className="text-sm text-ink-muted">No credentials available to Imago yet.</p>
        )}
      </SettingsSection>
    </div>
  );
}
