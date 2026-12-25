import { useEffect, useState } from 'react';
import type { PopoverContentProps } from '@radix-ui/react-popover';
import { followKeyboardViewport, readKeyboardOver, readKeyboardViewport } from './keyboard-viewport';
import { useKeyboardOver } from './keyboard-state';

type Padding = NonNullable<PopoverContentProps['collisionPadding']>;

/** Kept between a popover and the keyboard, and between it and the top of the screen. */
const GAP = 8;

/** `padding` with the keyboard's own height under it. */
const overKeyboard = (padding: Padding, over: number): Padding => {
  if (over === 0) return padding;
  const sides = typeof padding === 'number' ? { top: padding, right: padding, bottom: padding, left: padding } : padding;
  return { ...sides, bottom: Math.max(GAP, sides.bottom ?? 0) + over };
};

/**
 * Lifts a popover that Radix left with its foot under the keyboard: one opened above a trigger the
 * keyboard now covers, which Radix keeps against its trigger. Radix places the wrapper and this
 * moves the content in it, so neither undoes the other.
 */
const followLift = (content: HTMLElement): (() => void) => {
  const wrapper = content.parentElement;
  if (wrapper === null) return () => undefined;
  const lift = () => {
    const { visibleBottom, over } = readKeyboardOver();
    const { top, bottom } = wrapper.getBoundingClientRect();
    const room = top - (readKeyboardViewport().viewport?.offsetTop ?? 0) - GAP;
    const rise = over === 0 ? 0 : Math.max(0, Math.min(bottom + GAP - visibleBottom, room));
    content.style.translate = rise === 0 ? '' : `0 ${-Math.round(rise)}px`;
  };
  // Radix writes each new place to the wrapper's style; what it holds can change its height too.
  const placed = new MutationObserver(lift);
  placed.observe(wrapper, { attributes: true, attributeFilter: ['style'] });
  const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(lift);
  sized?.observe(wrapper);
  const unfollow = followKeyboardViewport(lift);
  lift();
  return () => {
    placed.disconnect();
    sized?.disconnect();
    unfollow();
  };
};

/**
 * Props for a Radix popover's content that keep all of it above the iOS app's keyboard. Radix
 * measures the screen by visualViewport, which that keyboard does not shrink; in a browser it does,
 * and these change nothing.
 */
export function useClearOfKeyboard(collisionPadding: Padding): Pick<PopoverContentProps, 'collisionPadding'> & { ref: (content: HTMLElement | null) => void } {
  const over = useKeyboardOver();
  const [content, setContent] = useState<HTMLElement | null>(null);
  useEffect(() => (content === null ? undefined : followLift(content)), [content]);
  return { collisionPadding: overKeyboard(collisionPadding, over), ref: setContent };
}
