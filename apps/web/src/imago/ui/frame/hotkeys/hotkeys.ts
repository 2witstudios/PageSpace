import { getEffectiveBinding, matchesKeyEvent } from '@/imago/retained/stores/useHotkeyStore';

/** The parts of a keydown a hotkey reads. */
export type HotkeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing'>;

/**
 * The binding a classic hotkey id answers to: the one chosen on /account/hotkeys, or the registry's
 * default with `Meta` meaning ⌘ on a Mac or iPad and Ctrl elsewhere. '' when turned off.
 */
export type BindingOf = (id: string) => string;

/**
 * Whether a keydown fires a hotkey. The same registry (retained/lib/hotkeys/registry.ts), store and
 * matcher as classic, so a binding saved on /account/hotkeys works in Imago too. A key pressed while
 * an input method is composing belongs to the composition.
 */
export const firesHotkey = (id: string, event: HotkeyEvent, bindingOf: BindingOf = getEffectiveBinding): boolean =>
  !event.isComposing && matchesKeyEvent(bindingOf(id), event);

/** Whether a keydown happened inside a rich-text editor (a document's, a message's). */
export const isRichTextTarget = (target: EventTarget | null): boolean =>
  typeof Element !== 'undefined' &&
  target instanceof Element &&
  target.closest('[contenteditable]:not([contenteditable="false"])') !== null;

/** Whether a keydown happened in a text field or a rich-text editor. */
export const isTypingTarget = (target: EventTarget | null): boolean =>
  isRichTextTarget(target) ||
  (typeof Element !== 'undefined' && target instanceof Element && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'));

export type TabHotkey =
  | { readonly kind: 'step'; readonly step: 1 | -1 }
  | { readonly kind: 'go'; readonly index: number }
  | { readonly kind: 'close' }
  | { readonly kind: 'new' };

const GO_TO = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

/**
 * Classic's tab keys (TabBar.tsx): Ctrl-Tab / Ctrl-Shift-Tab step through the tabs and ⌘1–⌘9 go to
 * one, in a field too (they type nothing). ⌘W closes the active tab and Alt-T opens a new one, but not
 * while typing (Alt-T types a † on a Mac).
 */
export const tabHotkeyOf = (event: HotkeyEvent, typing: boolean, bindingOf: BindingOf = getEffectiveBinding): TabHotkey | null => {
  if (firesHotkey('tabs.cycle-next', event, bindingOf)) return { kind: 'step', step: 1 };
  if (firesHotkey('tabs.cycle-prev', event, bindingOf)) return { kind: 'step', step: -1 };
  const go = GO_TO.find((n) => firesHotkey(`tabs.go-to-${n}`, event, bindingOf));
  if (go !== undefined) return { kind: 'go', index: go - 1 };
  if (!typing && firesHotkey('tabs.close', event, bindingOf)) return { kind: 'close' };
  if (!typing && firesHotkey('tabs.new', event, bindingOf)) return { kind: 'new' };
  return null;
};
