// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MentionPickerPortal } from '@/imago/retained/components/mentions/MentionPickerPortal';
import type { MentionSuggestion } from '@/types/mentions';

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '@/lib/auth/auth-fetch';

const mockFetch = fetchWithAuth as ReturnType<typeof vi.fn>;

const makeResponse = (items: MentionSuggestion[]) =>
  Promise.resolve({ json: () => Promise.resolve(items) });

const mockPosition = { top: 100, left: 200 };

describe('MentionPickerPortal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReturnValue(makeResponse([]));
  });

  it('renders nothing when closed', () => {
    const { container } = render(
      <MentionPickerPortal
        isOpen={false}
        position={mockPosition}
        driveId="drive-1"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when open but position is null', () => {
    const { container } = render(
      <MentionPickerPortal
        isOpen={true}
        position={null}
        driveId="drive-1"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('calls onClose when Escape is pressed', async () => {
    const onClose = vi.fn();

    render(
      <MentionPickerPortal
        isOpen={true}
        position={mockPosition}
        driveId="drive-1"
        onSelect={vi.fn()}
        onClose={onClose}
      />,
    );

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('hides tabs when allowedTypes restricts to a single tab', () => {
    render(
      <MentionPickerPortal
        isOpen={true}
        position={mockPosition}
        driveId="drive-1"
        allowedTypes={['page']}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('tab', { name: 'All' })).not.toBeInTheDocument();
  });
});
