import useSWR from 'swr';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import type { ModelSettings } from '@/lib/ai/shared/chat-types';

async function fetchModelSettings(url: string): Promise<ModelSettings> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error('Could not load model settings.');
  return response.json();
}

export function useModelSettings(driveId?: string | null) {
  const searchParams = new URLSearchParams({ view: 'models' });
  if (driveId) searchParams.set('driveId', driveId);
  const url = `/api/ai/settings?${searchParams}`;
  return useSWR(url, fetchModelSettings);
}
