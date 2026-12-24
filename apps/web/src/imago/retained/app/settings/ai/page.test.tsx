// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useRouter } from '@/imago/routing/navigation';
import LegacyAiSettingsPage from './page';

const { replace, useImagoAgents } = vi.hoisted(() => ({
  replace: vi.fn(),
  useImagoAgents: vi.fn(),
}));


vi.mock('@/imago/ui/frame/drives/home-drive-context', () => ({ useHomeDriveId: () => 'home-id' }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({ useImagoAgents }));
vi.mock('@/imago/ui/settings/assistant-preferences/assistant-preferences', () => ({
  AssistantModelDefaults: () => <button type="button">Chat model</button>,
}));

describe('legacy Imago model settings route', () => {
  it('opens the owner’s Imago Preferences when its page exists', () => {
    vi.mocked(useRouter).mockReturnValue({ ...useRouter(), replace });
    useImagoAgents.mockReturnValueOnce({ agents: [{ key: 'imago', pageId: 'imago-id' }], isLoading: false });
    render(<LegacyAiSettingsPage />);
    expect(replace).toHaveBeenCalledWith('/home-id/files/imago-id?tab=settings&category=behavior');
  });

  it('shows model controls if Imago has yet to be provisioned', () => {
    replace.mockClear();
    useImagoAgents.mockReturnValueOnce({ agents: [{ key: 'imago', pageId: null }], isLoading: false });
    render(<LegacyAiSettingsPage />);
    expect(screen.getByRole('button', { name: 'Chat model' })).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });
});
