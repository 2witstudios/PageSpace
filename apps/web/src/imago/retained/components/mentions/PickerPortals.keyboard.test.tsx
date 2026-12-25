// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { CommandPickerPanelProps } from '@/imago/retained/components/commands/CommandPicker';

vi.mock('@/components/mentions/MentionPicker', () => ({
  TAB_TYPES: { all: ['page'], people: [], pages: ['page'], groups: [] },
  MentionPickerPanel: () => <div data-testid="mention-panel" />,
}));
vi.mock('@/imago/retained/components/commands/CommandPicker', () => ({
  CommandPickerPanel: () => <div data-testid="command-panel" />,
}));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(async () => ({ json: async () => [] })),
}));

const { MentionPickerPortal } = await import('./MentionPickerPortal');
const { CommandPickerPortal } = await import('@/imago/retained/components/commands/CommandPickerPortal');

/** iOS: the keyboard leaves the layout viewport alone and shrinks only the visual one. */
const LAYOUT_HEIGHT = 844;
const viewport = { height: LAYOUT_HEIGHT, offsetTop: 0, width: 390 };

beforeEach(() => {
  viewport.height = LAYOUT_HEIGHT;
  viewport.offsetTop = 0;
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get height() { return viewport.height; },
      get offsetTop() { return viewport.offsetTop; },
      get width() { return viewport.width; },
    },
  });
  Object.defineProperty(document.documentElement, 'clientHeight', { value: LAYOUT_HEIGHT, configurable: true });
  const portals = document.createElement('div');
  portals.id = 'retained-portals';
  document.body.appendChild(portals);
});

afterEach(() => {
  cleanup();
  document.getElementById('retained-portals')?.remove();
  // @ts-expect-error jsdom has no visualViewport of its own
  delete window.visualViewport;
});

const picker = (kind: string) => document.querySelector<HTMLElement>(`[data-retained-picker="${kind}"]`);

const commandPanel = {} as Omit<CommandPickerPanelProps, 'className'>;

const renderBoth = (position: { bottom?: number; top?: number; left: number; width: number }) => {
  render(
    <>
      <MentionPickerPortal isOpen position={position} driveId="d" onSelect={() => {}} onClose={() => {}} />
      <CommandPickerPortal isOpen position={position} onClose={() => {}} onDismiss={() => {}} {...commandPanel} />
    </>,
  );
};

describe('the @mention and /command pickers with the on-screen keyboard up', () => {
  it('fit between the top of the visible screen and the composer above the keyboard', () => {
    viewport.height = 500;
    // A composer at 440px in the frame that ends at the keyboard: the picker's bottom edge at 432px.
    renderBoth({ bottom: 412, left: 12, width: 300 });
    for (const kind of ['mention', 'command']) {
      expect(picker(kind)?.style.bottom).toBe('412px');
      expect(picker(kind)?.style.maxHeight).toBe('424px');
    }
  });

  it('follow a visual viewport Safari panned down', () => {
    viewport.height = 500;
    viewport.offsetTop = 40;
    renderBoth({ bottom: 372, left: 12, width: 300 });
    for (const kind of ['mention', 'command']) expect(picker(kind)?.style.maxHeight).toBe('424px');
  });

  it('opening downward, stop at the keyboard', () => {
    viewport.height = 500;
    renderBoth({ top: 348, left: 12, width: 300 });
    for (const kind of ['mention', 'command']) expect(picker(kind)?.style.maxHeight).toBe('144px');
  });

  it('with the keyboard down, use the whole screen above the composer', () => {
    renderBoth({ bottom: 92, left: 12, width: 300 });
    for (const kind of ['mention', 'command']) expect(picker(kind)?.style.maxHeight).toBe('744px');
  });
});
