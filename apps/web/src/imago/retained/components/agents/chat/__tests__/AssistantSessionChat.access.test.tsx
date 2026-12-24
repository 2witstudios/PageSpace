// @vitest-environment jsdom
/** An open assistant chat hears, on the connection its own app holds, that Assistant access changed in another window. */
import { act, render, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), scope: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', async (original) => ({ ...(await original<object>()), fetchWithAuth: api.fetchWithAuth }));
vi.mock('../SessionChat', () => ({ SessionChatView: ({ spendScope }: { spendScope: unknown }) => { api.scope(spendScope); return null; } }));
vi.mock('../useAssistantSessionChat', () => ({ useAssistantSessionChat: () => ({}), useAssistantContextRef: () => ({ routeType: 'drive', driveId: 'd1' }) }));

import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import AssistantSessionChat from '../AssistantSessionChat';

beforeEach(() => vi.clearAllMocks());

it('should ask again who pays, and name the new answer', async () => {
  const handlers = new Map<string, () => void>();
  useSocketStore.setState({ socket: { on: (event: string, run: () => void) => handlers.set(event, run), off: () => {} } as never });
  const answer = (driveId: string | null) => ({ ok: true, json: async () => ({ driveId }) });
  api.fetchWithAuth.mockResolvedValueOnce(answer('d1')).mockResolvedValueOnce(answer(null));
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AssistantSessionChat conversationId="c1" driveId="d1" context="page" />
    </SWRConfig>,
  );
  await waitFor(() => expect(api.scope).toHaveBeenLastCalledWith({ driveId: 'd1', isResolving: false, isGlobal: true }));
  act(() => handlers.get('spend:preferences')?.());
  await waitFor(() => expect(api.scope).toHaveBeenLastCalledWith({ driveId: null, isResolving: false, isGlobal: true }));
});
