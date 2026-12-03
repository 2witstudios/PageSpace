import { NextResponse } from 'next/server';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getManagedProviderKey } from '@/lib/ai/core/ai-utils';
import { validateLocalProviderURL } from '@pagespace/lib/security/url-validator';

export async function discoverOllamaModels(userId: string) {
  try {
    // Get managed Ollama base URL
    const ollamaSettings = getManagedProviderKey('ollama');

    if (!ollamaSettings || !ollamaSettings.baseUrl) {
      return NextResponse.json({
        success: false,
        error: 'Local models are unavailable.',
        models: {}
      }, { status: 503 });
    }

    // Check if desktop bridge is available for local AI
    const { isFetchBridgeInitialized, getFetchBridge } = await import('@/lib/fetch-bridge');
    const useDesktopBridge = isFetchBridgeInitialized() && getFetchBridge().isUserConnected(userId);

    // Basic URL format validation applies to both paths
    try { new URL(ollamaSettings.baseUrl); } catch {
      return NextResponse.json({
        success: false,
        error: 'Local models are unavailable.',
        models: {}
      }, { status: 400 });
    }

    if (!useDesktopBridge) {
      // SECURITY: Full SSRF validation for direct server fetch
      const urlValidation = await validateLocalProviderURL(ollamaSettings.baseUrl);
      if (!urlValidation.valid) {
        loggers.ai.warn('SSRF protection: blocked Ollama URL', {
          userId,
          baseUrl: ollamaSettings.baseUrl,
          error: urlValidation.error,
        });
        return NextResponse.json({
          success: false,
          error: 'Local models are unavailable.',
          models: {}
        }, { status: 400 });
      }
    }

    try {
      // Connect to user's Ollama instance and fetch available models
      // When desktop bridge is connected, route through WebSocket to user's machine
      const fetchFn = useDesktopBridge
        ? (await import('@/lib/fetch-bridge/ws-proxy-fetch')).createWsProxyFetch(userId, getFetchBridge())
        : fetch;
      const ollamaResponse = await fetchFn(`${ollamaSettings.baseUrl}/api/tags`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(useDesktopBridge ? 10000 : 5000),
      });

      if (!ollamaResponse.ok) {
        throw new Error(`Ollama responded with status ${ollamaResponse.status}`);
      }

      const ollamaData = await ollamaResponse.json();

      // Transform Ollama's response format to our expected format
      const models: Record<string, string> = {};

      if (ollamaData.models && Array.isArray(ollamaData.models)) {
        ollamaData.models.forEach((model: { name?: string; [key: string]: unknown }) => {
          if (model.name) {
            // Use the model name as both key and display name
            // Remove any size suffix for cleaner display
            const displayName = model.name.replace(/:latest$/, '').replace(/:/g, ' ');
            models[model.name] = displayName.charAt(0).toUpperCase() + displayName.slice(1);
          }
        });
      }

      loggers.ai.info('Successfully fetched Ollama models', {
        userId,
        baseUrl: ollamaSettings.baseUrl,
        modelCount: Object.keys(models).length
      });

      return NextResponse.json({
        success: true,
        models,
        modelCount: Object.keys(models).length
      });

    } catch (fetchError) {
      loggers.ai.error('Failed to fetch models from Ollama', fetchError as Error, {
        userId,
        baseUrl: ollamaSettings.baseUrl
      });

      // Return fallback models if Ollama is unreachable
      const fallbackModels = {
        'llama3.2:latest': 'Llama 3.2',
        'llama3.2:3b': 'Llama 3.2 3B',
        'llama3.1:latest': 'Llama 3.1 8B',
        'codellama:latest': 'Code Llama',
        'mistral:latest': 'Mistral 7B',
        'qwen2.5:latest': 'Qwen 2.5',
        'qwen2.5-coder:latest': 'Qwen 2.5 Coder',
        'gemma2:latest': 'Gemma 2',
        'phi3:latest': 'Phi-3',
      };

      return NextResponse.json({
        success: false,
        error: 'Could not reach local models.',
        models: fallbackModels,
        isFallback: true
      }, { status: 200 }); // Still return 200 since we provide fallback models
    }

  } catch (error) {
    loggers.ai.error('Ollama models discovery error', error as Error);
    return NextResponse.json({
      success: false,
      error: 'Failed to discover Ollama models',
      models: {}
    }, { status: 500 });
  }
}
