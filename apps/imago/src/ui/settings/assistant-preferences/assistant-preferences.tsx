'use client';

import { useEffect } from 'react';
import { Switch } from '@/retained/components/ui/switch';
import { useAssistantSettingsStore } from '@/retained/stores/useAssistantSettingsStore';
import { SettingsGroup, SettingsRow, SettingsSection } from '../settings-screen/settings-screen';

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
  );
}
