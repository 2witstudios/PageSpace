/**
 * The classic assistant surfaces name who pays for the drive the SERVER counts for a message from here,
 * not for the drive in the address, and name nothing until it has answered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const seen = vi.hoisted(() => ({ surface: vi.fn(), strip: vi.fn(), asked: vi.fn(), ask: vi.fn(), location: { driveId: null as string | null, isResolving: false } as import('@/hooks/useAssistantSpendDrive').AssistantSpendDrive }));
vi.mock('@/hooks/useAssistantSpendDrive', () => ({ useAssistantSpendDrive: (place: unknown) => { seen.asked(place); return seen.location; } }));
vi.mock('../SpendSurface', () => ({ SpendSurfaceProvider: ({ children, ...props }: { children: React.ReactNode }) => { seen.surface(props); return children; }, useSpendSurface: () => null }));
vi.mock('../ComposerSpendStrip', () => ({ ComposerSpendStrip: (props: unknown) => { seen.strip(props); return null; } }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard/d-address', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/contexts/GlobalChatContext', () => ({ useGlobalChatConversation: () => ({ currentConversationId: 'c1', isInitialized: true, createNewConversation: vi.fn(), rejoinGlobalStream: vi.fn() }) }));
vi.mock('@/lib/auth/auth-fetch', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn(async () => new Response('{}', { status: 200 })) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1' }, isLoading: false, isAuthenticated: true }) }));
vi.mock('@/lib/ai/shared', async (original) => ({ ...(await original<object>()), useProviderSettings: () => ({ isLoading: false, isAnyProviderConfigured: true, needsSetup: false, refresh: vi.fn() }) }));
vi.mock('@/hooks/useHomeSignals', () => ({ useHomeSignals: () => ({ line: { greeting: 'Good morning.', lead: null, rest: [], icon: null, suggestions: [], leadHref: null }, isLoading: false, signInRequired: null }) }));
vi.mock('@/components/ai/voice/realtime', () => ({ VoiceCallBarForConversation: () => null }));
vi.mock('@/stores/useSocketStore', () => ({ useSocketStore: Object.assign((select: (state: unknown) => unknown) => select({ socket: null, connectionStatus: 'disconnected', connect: vi.fn() }), { getState: () => ({ socket: null, connect: vi.fn() }), subscribe: () => () => {} }) }));
vi.mock('@/components/ai/btw/useSideQuestion', async (original) => ({ ...(await original<object>()), useSideQuestion: () => ({ state: null, ask: seen.ask, dismiss: vi.fn() }) }));
vi.mock('@/components/ai/chat/input', () => ({ ChatInput: ({ value, onChange, onSideQuestion }: { value: string; onChange: (value: string) => void; onSideQuestion: () => void }) => <><input data-testid="input" value={value} onChange={(event) => onChange(event.target.value)} /><button data-testid="btw" onClick={onSideQuestion} /></> }));

import { useDriveStore } from '@/hooks/useDrive';
import SidebarChatTab from '@/components/layout/right-sidebar/ai-assistant/SidebarChatTab';
import GlobalAssistantView from '@/components/layout/middle-content/page-views/dashboard/GlobalAssistantView';

beforeEach(() => {
  vi.clearAllMocks();
  useDriveStore.setState({ drives: [{ id: 'd-address', name: 'Here', slug: 'here', isOwned: true }] as never, fetchDrives: async () => {} });
});

describe.each([['the sidebar', SidebarChatTab], ['the dashboard', GlobalAssistantView]])('%s', (_label, Surface) => {
  it.each([
    ['the drive the server names', { driveId: 'd-server', isResolving: false }],
    ['no drive while it is being read', { driveId: null, isResolving: true }],
    ['another try after a failed read', { driveId: null, isResolving: true, retry: () => {} }],
  ])('should pass on %s', (_case, location) => {
    seen.location = location;
    render(<Surface />);
    expect(seen.asked).toHaveBeenLastCalledWith(expect.objectContaining({ routeType: 'drive', driveId: 'd-address' }));
    expect(seen.surface).toHaveBeenLastCalledWith({ conversationId: 'c1', driveId: location.driveId, isGlobal: true, isResolving: location.isResolving });
    expect(seen.strip).toHaveBeenLastCalledWith(expect.objectContaining({ ...location, conversationId: 'c1', isGlobal: true }));
  });

  it('should ask a side question from the place the person is', () => {
    seen.location = { driveId: 'd-server', isResolving: false };
    render(<Surface />);
    fireEvent.change(screen.getByTestId('input'), { target: { value: '/btw why?' } });
    fireEvent.click(screen.getByTestId('btw'));
    expect(seen.ask).toHaveBeenCalledWith('why?', expect.objectContaining({ routeType: 'drive', driveId: 'd-address' }), expect.any(Function));

    // Refused: it is in the field again.
    expect(screen.getByTestId<HTMLInputElement>('input').value).toBe('');
    act(() => (seen.ask.mock.lastCall?.[2] as () => void)());
    expect(screen.getByTestId<HTMLInputElement>('input').value).toBe('/btw why?');
  });
});
