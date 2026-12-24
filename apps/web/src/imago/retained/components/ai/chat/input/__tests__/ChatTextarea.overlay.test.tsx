// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChatTextarea } from '../ChatTextarea';

describe('ChatTextarea mirror', () => {
  it.each([
    ['main', undefined, 'px-3'],
    ['sidebar', undefined, 'px-2.5'],
    ['sidebar', 'px-4 tracking-wide w-1/2', 'px-4'],
  ] as const)('shares the %s surface and layout overrides (%s)', (variant, className, padding) => {
    const props = { onChange: () => {}, onSend: () => {}, variant, className };
    const { container, rerender } = render(<ChatTextarea {...props} value="@[Brief](p1:page)" />);
    const textarea = container.querySelector('textarea')!;
    const overlay = container.querySelector('[data-mention-overlay]');
    const surface = [padding, 'py-2', 'text-chat', 'leading-relaxed', 'border-0', 'box-border', 'whitespace-pre-wrap', 'break-words', 'min-h-[36px]', 'max-h-48'];

    expect(textarea).toHaveClass(...surface);
    expect(overlay).toHaveClass(...surface);
    expect(textarea).not.toHaveClass('md:text-sm');
    expect(textarea).not.toHaveClass('text-base');
    if (className) {
      expect(textarea).toHaveClass('tracking-wide', 'w-1/2');
      expect(textarea).not.toHaveClass('w-full');
      expect(overlay).toHaveClass('tracking-wide');
    }
    expect(textarea).toHaveClass('text-transparent', 'caret-foreground', 'selection:text-transparent', 'selection:bg-primary/25');

    rerender(<ChatTextarea {...props} value="Plain text" />);
    expect(container.querySelector('[data-mention-overlay]')).toBeNull();
    expect(textarea).not.toHaveClass('text-transparent');
    expect(textarea).not.toHaveClass('selection:text-transparent');
    if (className) expect(textarea).toHaveClass('w-1/2');
  });

  it.each(['sidebar', 'main'] as const)(
    'suppresses the global focus-visible halo on %s variant',
    (variant) => {
      const { container } = render(
        <ChatTextarea value="" onChange={() => {}} onSend={() => {}} variant={variant} />
      );
      const textarea = container.querySelector('textarea')!;

      expect(textarea).toHaveClass('focus-visible:shadow-none');
      if (variant === 'main') {
        expect(textarea).toHaveClass('dark:shadow-xs');
      } else {
        expect(textarea).not.toHaveClass('dark:shadow-xs');
      }
    }
  );
});
