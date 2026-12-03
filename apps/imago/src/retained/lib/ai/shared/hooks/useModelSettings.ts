import useSWR from 'swr';
import { fetchWithAuth } from '@/retained/lib/auth/auth-fetch';
import type { ModelSettings } from '../chat-types';

async function fetchModelSettings(url: string): Promise<ModelSettings> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error('Could not load model settings.');
  return response.json();
}

export function useModelSettings(driveId?: string | null) {
  const url = driveId ? `/api/ai/settings?driveId=${encodeURIComponent(driveId)}` : '/api/ai/settings';
  return useSWR(url, fetchModelSettings);
}
