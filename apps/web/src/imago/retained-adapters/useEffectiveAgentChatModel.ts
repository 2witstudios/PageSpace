'use client';

import { useEffect } from 'react';
import { DEFAULT_AI_MODEL } from '@pagespace/lib/ai/model-defaults';
import { useImagoPageId } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { useAssistantSettingsStore } from '@/imago/retained/stores/useAssistantSettingsStore';

export function useEffectiveAgentChatModel(agentId: string | null, pageModel: string | null | undefined): string {
  const imagoPageId = useImagoPageId();
  const isBuiltin = imagoPageId !== null && imagoPageId === agentId;
  const accountModel = useAssistantSettingsStore((state) => state.currentModel);
  const loadSettings = useAssistantSettingsStore((state) => state.loadSettings);
  useEffect(() => {
    if (isBuiltin) void loadSettings();
  }, [isBuiltin, loadSettings]);

  return isBuiltin ? accountModel || DEFAULT_AI_MODEL : pageModel || '';
}
