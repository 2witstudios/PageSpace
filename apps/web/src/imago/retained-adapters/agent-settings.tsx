'use client';

import { AssistantPreferences } from '@/imago/ui/settings/assistant-preferences/assistant-preferences';
import { AssistantEnvironments } from '@/imago/ui/settings/assistant-environments/assistant-environments';
import { ImagoAccounts } from '@/imago/ui/settings/imago-accounts/imago-accounts';
import { useEffect, useRef, useState } from 'react';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from '@/components/ai/page-agents/PageAgentSettingsTab';
import type { AgentSettingsCategory } from '@/components/ai/page-agents/AgentSettingsMenu';
import { useAgentConfig } from '@/lib/ai/shared/hooks/useAgentConfig';
import { useProviderSettings } from '@/lib/ai/shared/hooks/useProviderSettings';
import { usePermissions } from '@/hooks/usePermissions';
import { Button } from '@/components/ui/button';
import { AgentScheduledPanel } from '@/components/ai/page-agents/AgentScheduledPanel';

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
  const scroller = useRef<HTMLDivElement>(null);
  // One form serves every category, so its scroll position would carry over to the next one.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [category]);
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
      </div>
    );
  }

  if (canEdit && isAssistant && category === 'tools') {
    return <AssistantEnvironments />;
  }

  if (canEdit && isAssistant && category === 'accounts') {
    return <ImagoAccounts pageId={pageId} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {canEdit ? (
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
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
          className="flex flex-none items-center gap-2.5 border-t bg-background/90 px-4 py-3 sm:px-9 backdrop-blur"
        >
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-status-warning" />
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">Unsaved changes to {categoryTitle}</span>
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
