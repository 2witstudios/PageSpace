'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { useSWRConfig } from 'swr';
import { patch } from '@/imago/retained/lib/auth/auth-fetch';
import { useAssistantSettingsStore } from '@/imago/retained/stores/useAssistantSettingsStore';
import type { ModelSettings } from '@/imago/retained/lib/ai/shared/chat-types';
import { ProviderModelControls, type ProviderModelControlsProps } from './ProviderModelControls';

export interface ProviderModelSelectorProps extends Omit<ProviderModelControlsProps, 'onSelect' | 'allowPaidModels'> {
  onChange?: (provider: string, model: string) => void;
}

/** Changes the account default from the composer or the settings screen. */
export function ProviderModelSelector({ onChange, disabled, ...props }: ProviderModelSelectorProps) {
  const [saving, setSaving] = useState(false);
  const { mutate } = useSWRConfig();
  const setProviderSettings = useAssistantSettingsStore((state) => state.setProviderSettings);

  async function saveModel(provider: string, model: string) {
    setSaving(true);
    try {
      const selected = await patch<{ provider: string; model: string }>('/api/ai/settings', { provider, model });
      (onChange ?? setProviderSettings)(selected.provider, selected.model);
      await mutate(
        (key) => typeof key === 'string' && (key === '/api/ai/settings' || key.startsWith('/api/ai/settings?')),
        (current: ModelSettings | undefined) => current && { ...current, currentProvider: selected.provider, currentModel: selected.model },
        { revalidate: false },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to update chat model');
    } finally {
      setSaving(false);
    }
  }

  return <ProviderModelControls {...props} disabled={disabled || saving} onSelect={saveModel} />;
}
