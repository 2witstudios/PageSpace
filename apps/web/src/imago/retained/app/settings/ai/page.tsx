'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useImagoAgents } from '@/ui/chat/use-chat-data/use-chat-data';
import { imagoPageIdOf } from '@/ui/chat/chat-agents/chat-agents';
import { fileHref } from '@/ui/files/files-browser/files-browser-model';
import { useHomeDriveId } from '@/ui/frame/drives/home-drive-context';
import { AssistantModelDefaults } from '@/ui/settings/assistant-preferences/assistant-preferences';
import { SettingsScreen } from '@/ui/settings/settings-screen/settings-screen';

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
