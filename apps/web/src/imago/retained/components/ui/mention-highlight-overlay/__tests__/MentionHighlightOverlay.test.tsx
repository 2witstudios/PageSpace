// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { COMMAND_TOKEN_TYPE } from '@/imago/retained/lib/tokens/message-tokens';
import { MentionHighlightOverlay } from '../MentionHighlightOverlay';

describe('MentionHighlightOverlay', () => {
  it('preserves trailing lines and applies highlights without changing glyph metrics', () => {
    const { container } = render(
      <MentionHighlightOverlay
        value={'/plan @Doc\n\n'}
        mentions={[
          { start: 0, end: 5, label: 'plan', id: 'plan', type: COMMAND_TOKEN_TYPE },
          { start: 6, end: 10, label: 'Doc', id: 'doc', type: 'page' },
        ]}
      />
    );
    const overlay = container.firstElementChild!;
    expect(overlay).toHaveAttribute('aria-hidden', 'true');
    expect(overlay).toHaveAttribute('data-mention-overlay', '');
    expect(overlay.textContent).toBe('/plan @Doc\n\n\u200B');
    expect(overlay).toHaveClass('inset-s-0', 'top-0', 'break-words');
    expect(overlay).not.toHaveClass('[overflow-wrap:anywhere]');

    const tokens = [...overlay.querySelectorAll('.text-primary')];
    expect(tokens.map((token) => token.textContent)).toEqual(['/plan', '@Doc']);
    for (const token of tokens) {
      expect(token.className).not.toMatch(/(?:^|\s)(?:[pm][xy]-|border|font-(?:bold|semibold|medium)|inline-block)/);
    }
  });
});
