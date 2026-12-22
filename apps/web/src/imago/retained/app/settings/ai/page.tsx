'use client';

import { useEffect } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { useImagoAgents } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { imagoPageIdOf } from '@/imago/ui/chat/chat-agents/chat-agents';
import { fileHref } from '@/imago/ui/files/files-browser/files-browser-model';
import { useHomeDriveId } from '@/imago/ui/frame/drives/home-drive-context';
import { AssistantModelDefaults } from '@/imago/ui/settings/assistant-preferences/assistant-preferences';
import { SettingsScreen } from '@/imago/ui/settings/settings-screen/settings-screen';

export default function LegacyAiSettingsPage() {
  const router = useRouter();
  const homeDriveId = useHomeDriveId();
  const { agents, isLoading } = useImagoAgents();
  const imagoPageId = imagoPageIdOf(agents);
  const preferencesHref = homeDriveId && imagoPageId
    ? `${fileHref(homeDriveId, imagoPageId)}?tab=settings&category=behavior`
    : null;

  useEffect(() => {
    if (preferencesHref) router.replace(preferencesHref);
  }, [preferencesHref, router]);

  return (
    <SettingsScreen title="Model defaults">
      {isLoading || preferencesHref
        ? <p role="status" className="text-sm text-muted-foreground">Opening Imago Preferences…</p>
        : <AssistantModelDefaults />}
    </SettingsScreen>
  );
}
