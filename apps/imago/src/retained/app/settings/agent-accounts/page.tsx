'use client';

import { SettingsScreen } from '@/ui/settings/settings-screen/settings-screen';
import { AgentAccountsPanel } from '@/retained/components/agent-accounts/AgentAccountsPanel';

/**
 * Personal settings → Agent accounts: API keys the signed-in person's global assistant can use (G2).
 * The same panel as an agent page's Accounts settings, scoped to accounts the person owns, laid out as
 * the account route's screen (C-Account-AgentAccounts): one lede, the accounts, then the add form inline.
 */
export default function AgentAccountsSettingsPage() {
  return (
    <SettingsScreen title="Agent accounts" lede="Manage credentials Imago can use.">
      {/* Classic owns this URL outside the Imago base path. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className="self-start rounded-sm text-sm text-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4" href="/settings/agent-accounts">
        Manage connected accounts, approvals, grants, and page-owned credentials
      </a>
      <AgentAccountsPanel scope={{ kind: 'user' }} layout="page" />
    </SettingsScreen>
  );
}
