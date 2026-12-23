/**
 * useProviderSettings - Shared hook for AI provider configuration
 * Used by both Agent engine and Global Assistant engine
 */

import { useState, useEffect, useCallback } from 'react';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { DEFAULT_PROVIDER } from '@/imago/retained/lib/ai/core/ai-providers-config';
import type { ProviderSettings } from '@/lib/ai/shared/chat-types';

interface UseProviderSettingsOptions {
  /**
   * Optional page ID for page-specific settings
   */
  pageId?: string;
}

interface UseProviderSettingsResult {
  /** Whether provider settings are still loading */
  isLoading: boolean;
  /** Provider settings from backend */
  providerSettings: ProviderSettings | null;
  /** Whether any provider is configured */
  isAnyProviderConfigured: boolean;
  /** Whether settings require setup (no providers configured) */
  needsSetup: boolean;
  /** Selected provider */
  selectedProvider: string;
  /** Set selected provider */
  setSelectedProvider: (provider: string) => void;
  /** Selected model */
  selectedModel: string;
  /** Set selected model */
  setSelectedModel: (model: string) => void;
  /** @deprecated Model choices now come from the drive-scoped catalog. */
  isProviderConfigured: (provider: string) => boolean;
  /** Reload provider settings */
  refresh: () => Promise<void>;
}

/**
 * Hook for managing AI provider settings
 * Handles loading, caching, and checking provider configuration
 */
export function useProviderSettings({
  pageId,
}: UseProviderSettingsOptions = {}): UseProviderSettingsResult {
  const [isLoading, setIsLoading] = useState(true);
  const [providerSettings, setProviderSettings] = useState<ProviderSettings | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<string>(DEFAULT_PROVIDER);
  const [selectedModel, setSelectedModel] = useState<string>('');

  // Load provider settings
  const loadProviderSettings = useCallback(async () => {
    try {
      setIsLoading(true);
      const searchParams = new URLSearchParams({ view: 'models' });
      if (pageId) searchParams.set('pageId', pageId);
      const endpoint = `/api/ai/chat?${searchParams}`;
      const response = await fetchWithAuth(endpoint);

      if (response.ok) {
        const data: ProviderSettings = await response.json();
        setProviderSettings(data);

        // Set current provider and model from server
        setSelectedProvider(data.currentProvider);
        setSelectedModel(data.currentModel);
      }
    } catch (error) {
      console.error('Failed to load provider settings:', error);
    } finally {
      setIsLoading(false);
    }
  }, [pageId]);

  // Load on mount
  useEffect(() => {
    loadProviderSettings();
  }, [loadProviderSettings]);

  // Derived state
  const isAnyProviderConfigured = providerSettings?.isAnyProviderConfigured || false;
  const needsSetup = !isAnyProviderConfigured;

  return {
    isLoading,
    providerSettings,
    isAnyProviderConfigured,
    needsSetup,
    isProviderConfigured: () => false,
    selectedProvider,
    setSelectedProvider,
    selectedModel,
    setSelectedModel,
    refresh: loadProviderSettings,
  };
}
