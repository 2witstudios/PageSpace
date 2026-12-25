// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientExtensions } from '@/lib/editor/client-schema';

type CapacitorWindow = Window & { Capacitor?: { isNativePlatform: () => boolean; getPlatform: () => string } };

const setNative = (native: boolean) => {
  (window as CapacitorWindow).Capacitor = native ? { isNativePlatform: () => true, getPlatform: () => 'ios' } : undefined;
};

/** Taps a link in an editable document through ProseMirror's own click prop, as the view does. */
const tapLink = () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: clientExtensions({ readOnly: false, isPaginated: false }),
    content: '<p><a href="https://pagespace.ai/p/p1">a page</a></p>',
  });
  const link = editor.view.dom.querySelector('a');
  if (!link) throw new Error('the link was not rendered');
  const event = new MouseEvent('click', { button: 0 });
  Object.defineProperty(event, 'target', { value: link });
  editor.view.someProp('handleClick', (handle) => handle.call(editor.state.plugins[0], editor.view, 1, event) || undefined);
  const { target } = link;
  editor.destroy();
  return { opened: open.mock.calls.length, target };
};

afterEach(() => {
  setNative(false);
  vi.restoreAllMocks();
});

describe('a link tapped in an editable document', () => {
  it('in the native app, is left to useNativeLinks, which handles every new-tab link', () => {
    setNative(true);
    expect(tapLink()).toEqual({ opened: 0, target: '_blank' });
  });

  it('in a browser, opens as before', () => {
    expect(tapLink()).toEqual({ opened: 1, target: '_blank' });
  });
});
