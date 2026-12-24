import { act } from 'react';
import { getEffectiveBinding } from '@/imago/retained/stores/useHotkeyStore';

/** Presses Find in Page (⌘F on a Mac, Ctrl-F elsewhere) and says whether the page took the key from the browser. */
export const pressFind = (target: EventTarget = document.body): boolean => {
  const modifier = getEffectiveBinding('editing.find').startsWith('Ctrl+') ? { ctrlKey: true } : { metaKey: true };
  const event = new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ...modifier, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
};
