'use client';

import { useEffect } from 'react';
import { ProviderModelSelector } from '@/retained/components/ai/chat/input/ProviderModelSelector';
import { ImageGenerationSetting } from './image-generation-setting';
import { Switch } from '@/retained/components/ui/switch';
import { useAssistantSettingsStore } from '@/retained/stores/useAssistantSettingsStore';
import { SettingsGroup, SettingsRow, SettingsSection } from '../settings-screen/settings-screen';

export function AssistantModelDefaults() {
  return (
    <SettingsSection title="Model defaults">
      <SettingsGroup label="Model defaults">
        <SettingsRow label="Chat model" hint="Used for new chats that follow your account default." stacked>
          <ProviderModelSelector variant="outline" className="min-w-0 max-w-full" />
        </SettingsRow>
        <ImageGenerationSetting />
      </SettingsGroup>
    </SettingsSection>
  );
}

export function AssistantPreferences() {
  const load = useAssistantSettingsStore((state) => state.loadSettings);
  const showPageTree = useAssistantSettingsStore((state) => state.showPageTree);
  const setShowPageTree = useAssistantSettingsStore((state) => state.setShowPageTree);
  const webSearchEnabled = useAssistantSettingsStore((state) => state.webSearchEnabled);
  const setWebSearchEnabled = useAssistantSettingsStore((state) => state.setWebSearchEnabled);
  const writeMode = useAssistantSettingsStore((state) => state.writeMode);
  const setWriteMode = useAssistantSettingsStore((state) => state.setWriteMode);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-6">
      <SettingsSection title="Assistant preferences" description="Used by Imago and the Classic Global Assistant in this browser.">
        <SettingsGroup>
          <SettingsRow label="Include workspace structure">
            <Switch aria-label="Include workspace structure" checked={showPageTree} onCheckedChange={setShowPageTree} />
          </SettingsRow>
          <SettingsRow label="Web search">
            <Switch aria-label="Web search" checked={webSearchEnabled} onCheckedChange={setWebSearchEnabled} />
          </SettingsRow>
          <SettingsRow label="Allow changes">
            <Switch aria-label="Allow changes" checked={writeMode} onCheckedChange={setWriteMode} />
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
      <AssistantModelDefaults />
    </div>
  );
}
