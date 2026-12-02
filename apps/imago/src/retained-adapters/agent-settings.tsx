'use client';

import { AssistantPreferences } from '@/ui/settings/assistant-preferences/assistant-preferences';
import Link from 'next/link';
import { useRef, useState } from 'react';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from '@/retained/components/ai/page-agents/PageAgentSettingsTab';
import type { AgentSettingsCategory } from '@/retained/components/ai/page-agents/AgentSettingsMenu';
import { useAgentConfig } from '@/retained/lib/ai/shared/hooks/useAgentConfig';
import { useProviderSettings } from '@/retained/lib/ai/shared/hooks/useProviderSettings';
import { usePermissions } from '@/retained/hooks/usePermissions';
import { Button } from '@/retained/components/ui/button';
import { AgentScheduledPanel } from '@/retained/components/ai/page-agents/AgentScheduledPanel';

/**
 * One category of an agent's settings, under the page's settings sub-nav. The sub-nav picks the
 * category; the form is the classic one. While the form has unsaved edits a sticky bar names the
 * category and offers Discard and Save.
 */
export function AgentSettings({
  pageId,
  driveId,
  category,
  categoryTitle,
  isAssistant = false,
  onOpenConversation,
}: {
  readonly pageId: string;
  readonly driveId: string;
  readonly category: AgentSettingsCategory;
  readonly categoryTitle: string;
  readonly isAssistant?: boolean;
  /** Scheduled → a wakeup's conversation opens in the agent's Chat tab. */
  readonly onOpenConversation?: (conversationId: string) => void;
}) {
  const { permissions } = usePermissions(pageId);
  const { config, setConfig, revalidate } = useAgentConfig(pageId);
  const provider = useProviderSettings({ pageId });
  const form = useRef<PageAgentSettingsTabRef>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const canEdit = permissions?.canEdit === true;

  // Scheduled lists the viewer's OWN wakeups and watches, so it needs view access only, never the form.
  if (category === 'scheduled') {
    return (
      <div className="h-full min-h-0 overflow-y-auto p-4">
        <AgentScheduledPanel pageId={pageId} onOpenConversation={onOpenConversation} />
      </div>
    );
  }

  if (canEdit && isAssistant && category === 'behavior') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <AssistantPreferences />
        <div className="mt-4 flex flex-wrap gap-4 text-sm">
          <Link className="underline" href="/account/ai">Change the account chat model</Link>
          <Link className="underline" href="/account/personalization">Manage personalization and memory</Link>
        </div>
      </div>
    );
  }

  if (canEdit && isAssistant && category === 'tools') {
    return (
      <section className="space-y-3 p-4">
        <h2 className="font-medium">Home sandbox</h2>
        <p className="text-sm text-muted-foreground">New Imago and Classic Global Assistant sessions share your Home sandbox. Existing sessions keep their assigned machine. Both assistants can use other eligible environments when you ask.</p>
        <div className="flex flex-wrap gap-4 text-sm">
          <a className="underline" href={`/dashboard/${encodeURIComponent(driveId)}/settings/environments`}>Manage Home environments</a>
          {/* Classic owns this URL, outside Imago's Next.js base path. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a className="underline" href="/settings/local-envs">Manage local machines and approvals</a>
        </div>
      </section>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {canEdit ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PageAgentSettingsTab
            ref={form}
            pageId={pageId}
            driveId={driveId}
            category={category}
            config={config}
            onConfigUpdate={setConfig}
            onConfigRevalidate={revalidate}
            selectedProvider={provider.selectedProvider}
            selectedModel={provider.selectedModel}
            onProviderChange={provider.setSelectedProvider}
            onModelChange={provider.setSelectedModel}
            isProviderConfigured={provider.isProviderConfigured}
            onSavingChange={setSaving}
            onDirtyChange={setDirty}
          />
        </div>
      ) : (
        <p className="p-4 text-muted-foreground">Edit permission is required to configure this agent.</p>
      )}
      {canEdit && dirty && (
        <div
          role="region"
          aria-label="Unsaved changes"
          className="flex flex-none items-center gap-2.5 border-t bg-background/90 px-9 py-3 backdrop-blur"
        >
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-status-warning" />
          <span className="text-sm text-muted-foreground">Unsaved changes to {categoryTitle}</span>
          <div className="flex-1" />
          <Button variant="outline" size="sm" disabled={saving} onClick={() => form.current?.discardChanges()}>
            Discard
          </Button>
          <Button size="sm" disabled={saving || config === null} onClick={() => form.current?.submitForm()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
    </div>
  );
}
