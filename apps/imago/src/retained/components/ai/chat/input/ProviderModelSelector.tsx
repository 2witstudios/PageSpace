'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { useSWRConfig } from 'swr';
import { patch } from '@/retained/lib/auth/auth-fetch';
import { useAssistantSettingsStore } from '@/retained/stores/useAssistantSettingsStore';
import type { ChatModelChoice, ModelSettings } from '@/retained/lib/ai/shared/chat-types';
import { ChatModelPicker } from './ChatModelPicker';

export interface ProviderModelSelectorProps {
  provider?: string | null;
  model?: string | null;
  onChange?: (provider: string, model: string) => void;
  className?: string;
  disabled?: boolean;
  driveId?: string | null;
  compact?: boolean;
  label?: string;
  variant?: 'ghost' | 'outline';
}

/** Changes the account default from the composer or the settings screen. */
export function ProviderModelSelector({ onChange, disabled, ...props }: ProviderModelSelectorProps) {
  const [saving, setSaving] = useState(false);
  const { mutate } = useSWRConfig();
  const setProviderSettings = useAssistantSettingsStore((state) => state.setProviderSettings);

  async function saveModel({ provider, id }: ChatModelChoice) {
    setSaving(true);
    try {
      const selected = await patch<{ provider: string; model: string }>('/api/ai/settings', { provider, model: id });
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

  return <ChatModelPicker {...props} disabled={disabled || saving} onSelect={saveModel} />;
}
