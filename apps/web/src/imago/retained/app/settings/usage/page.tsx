'use client';

import { useEffect } from 'react';
import useSWR from 'swr';
import { useRouter, useSearchParams } from '@/imago/retained-adapters/navigation';
import Link from '@/imago/retained-adapters/link';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { AlertTriangle } from 'lucide-react';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { CreditBalanceCard } from '@/imago/retained/components/billing/CreditBalanceCard';
import { UsageBreakdownCard } from '@/imago/retained/components/billing/UsageBreakdownCard';
import { AgentSessionUsageCard } from '@/imago/retained/components/billing/AgentSessionUsageCard';
import { EnvironmentUsageCard } from '@/imago/retained/components/billing/EnvironmentUsageCard';
import { ConcurrencyCard } from '@/imago/retained/components/billing/ConcurrencyCard';
import { AutomationsCard } from '@/imago/retained/components/billing/AutomationsCard';
import {
  SettingsGroup,
  SettingsRow,
  SettingsScreen,
  SettingsSection,
} from '@/imago/ui/settings/settings-screen/settings-screen';

interface StorageSummary {
  quota: {
    formattedUsed: string;
    formattedQuota: string;
  };
}

const storageFetcher = async (url: string): Promise<StorageSummary> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  return response.json();
};

/** The storage entry: a link row to the storage screen, with the used and total space. */
function StorageLinkRow() {
  const { data } = useSWR<StorageSummary>('/api/storage/info', storageFetcher, {
    revalidateOnFocus: false,
  });

  return (
    <SettingsGroup label="Storage">
      <SettingsRow
        label={<Link href="/account/storage" className="hover:underline">Storage</Link>}
        hint={data ? `${data.quota.formattedUsed} of ${data.quota.formattedQuota} used` : undefined}
      >
        <Link href="/account/storage" className="text-sm text-accent-deep hover:underline">
          Details →
        </Link>
      </SettingsRow>
    </SettingsGroup>
  );
}

export default function UsagePage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { showBilling } = useBillingVisibility();
  const creditsParam = searchParams.get('credits');

  useEffect(() => {
    if (creditsParam) {
      const timer = setTimeout(() => {
        router.replace('/settings/usage');
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [creditsParam, router]);

  return (
    <SettingsScreen
      title="Usage"
      lede="Your personal credits, where they went, and the automations that spend them."
    >
      {showBilling && (creditsParam === 'pending' || creditsParam === 'success') && (
        <Alert>
          <AlertDescription>Check your top-up balance below. Credits appear after payment is confirmed.</AlertDescription>
        </Alert>
      )}
      {showBilling && creditsParam === 'failed' && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>Payment wasn’t confirmed. Check your top-up balance before trying again.</AlertDescription>
        </Alert>
      )}
      {showBilling && creditsParam === 'canceled' && (
        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            Credit purchase canceled. You can buy credits anytime.
          </AlertDescription>
        </Alert>
      )}

      <SettingsGroup label="Wallets">
        <SettingsRow label={<Link href="/account/wallets" className="hover:underline">Wallets</Link>} hint="Everything your AI can spend from and everything you fund." />
      </SettingsGroup>
      <CreditBalanceCard />
      <UsageBreakdownCard />

      <SettingsSection
        title="Agent sandboxes"
        description="Agent sandbox runtime and cost this period, for sessions that spent your own credits."
      >
        <AgentSessionUsageCard />
        <EnvironmentUsageCard />
        <ConcurrencyCard />
      </SettingsSection>

      <AutomationsCard />
      <StorageLinkRow />
    </SettingsScreen>
  );
}
