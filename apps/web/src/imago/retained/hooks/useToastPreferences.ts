import useSWR from 'swr';
import { fetchWithAuth, patch } from '@/imago/retained/lib/auth/auth-fetch';
import { useAuth } from '@/imago/retained/hooks/useAuth';
import type { ToastNotificationLevel } from '@/imago/retained/lib/notifications/toast-eligible-types';

interface ToastPreference {
  level: ToastNotificationLevel;
}

const fetcher = async (url: string): Promise<ToastPreference> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) {
    throw new Error('Failed to fetch toast notification preference');
  }
  return response.json();
};

const defaultPreference: ToastPreference = { level: 'all' };

export function useToastPreferences() {
  const { user } = useAuth();
  const { data, isLoading, mutate } = useSWR<ToastPreference>(
    user ? '/api/settings/toast-preferences' : null,
    fetcher,
    {
      revalidateOnFocus: false,
      dedupingInterval: 60000,
    }
  );

  const updateLevel = async (level: ToastNotificationLevel) => {
    const optimisticData: ToastPreference = { level };

    await mutate(
      async () => {
        await patch('/api/settings/toast-preferences', { level });
        return optimisticData;
      },
      {
        optimisticData,
        rollbackOnError: true,
        revalidate: false,
      }
    );
  };

  return {
    level: (data ?? defaultPreference).level,
    isLoading,
    /** The level is the saved one, not the default given before the user loads or after a failed read. */
    isSaved: data !== undefined,
    updateLevel,
  };
}
