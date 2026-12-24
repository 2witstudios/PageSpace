// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';
import { SuggestionProvider } from '@/imago/retained/components/providers/SuggestionProvider';
import { FloatingCellEditor } from '../FloatingCellEditor';

const keyboard = vi.hoisted(() => ({ isOpen: false, height: 0 }));
vi.mock('@/imago/retained/hooks/useMobileKeyboard', () => ({ useMobileKeyboard: () => keyboard }));
vi.mock('@/imago/retained/hooks/useSuggestion', () => ({
  useSuggestion: () => ({ handleKeyDown: () => undefined, items: [], selectedIndex: 0, actions: {} }),
}));
vi.mock('@/imago/retained/components/mentions/MentionPickerPortal', () => ({ MentionPickerPortal: () => null }));

/** iOS with the keyboard up: an 844px layout viewport, of which the visual one keeps 524px. */
beforeEach(() => {
  Object.defineProperty(document.documentElement, 'clientHeight', { value: 844, configurable: true });
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: { height: 524, offsetTop: 0, width: 390, addEventListener: () => undefined, removeEventListener: () => undefined },
  });
});

afterEach(() => {
  cleanup();
  keyboard.isOpen = false;
  keyboard.height = 0;
  // @ts-expect-error jsdom has no visualViewport of its own
  delete window.visualViewport;
});

describe('FloatingCellEditor above the on-screen keyboard', () => {
  test('a cell already above the keyboard keeps its editor on it', () => {
    keyboard.isOpen = true;
    keyboard.height = 320;
    render(
      <SuggestionProvider>
        <FloatingCellEditor
          value=""
          cellRect={{ top: 400, left: 10, width: 120, height: 36 }}
          isVisible
          onCommit={() => undefined}
          onCancel={() => undefined}
          onValueChange={() => undefined}
        />
      </SuggestionProvider>,
    );
    const editor = document.querySelector<HTMLElement>('input')?.closest<HTMLElement>('[style*="fixed"]');
    assert({
      given: 'a cell at 400–436px, a 320px keyboard covering 524–844px of an 844px screen',
      should: 'open the editor on the cell (the visible area ends at 524px, not at 524 − 320)',
      actual: editor?.style.top,
      expected: '400px',
    });
  });
});
