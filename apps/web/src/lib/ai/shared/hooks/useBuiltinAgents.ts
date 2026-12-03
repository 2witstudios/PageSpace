import useSWR from 'swr';
import type { BuiltinAgentPointer } from '@/app/api/user/builtin-agents/route';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { useAuthStore } from '@/stores/useAuthStore';

export function useBuiltinAgents() {
  const userId = useAuthStore((state) => state.user?.id);
  const { data, isLoading, error } = useSWR<{ agents: BuiltinAgentPointer[] }>(
    userId ? ['/api/user/builtin-agents', userId] as const : null,
    async ([url]) => {
      const response = await fetchWithAuth(url);
      if (!response.ok) throw new Error('Could not load built-in agents');
      return response.json();
    },
  );
  return {
    imagoPageId: data?.agents.find(({ key }) => key === 'imago')?.pageId ?? null,
    isLoading,
    error,
  };
}
