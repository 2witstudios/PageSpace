'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { isCapacitorApp, getPlatform } from '@/imago/retained/lib/capacitor-bridge';
import { keyboardSnapshot, readKeyboard, serverKeyboard, subscribeKeyboard } from '@/imago/lib/native/keyboard-state';

export interface UseMobileKeyboardReturn {
  /** Whether the keyboard is currently open */
  isOpen: boolean;
  /** Current keyboard height in pixels */
  height: number;
  /** Dismiss the keyboard (iOS only, no-op elsewhere) */
  dismiss: () => void;
  /** Scroll an element into view above the keyboard */
  scrollInputIntoView: (element: HTMLElement) => void;
}

/**
 * Hook to manage mobile keyboard interactions.
 *
 * Provides:
 * - Keyboard open/close state tracking
 * - Keyboard height for layout adjustments
 * - Dismiss function to programmatically close keyboard
 * - Helper to scroll inputs into view above keyboard
 *
 * Safe to call on all platforms - returns sensible defaults on desktop/web.
 *
 * @example
 * ```tsx
 * const { isOpen, height, dismiss } = useMobileKeyboard();
 *
 * // Dismiss keyboard after sending a message
 * const handleSend = () => {
 *   sendMessage();
 *   dismiss();
 * };
 * ```
 */
export function useMobileKeyboard(): UseMobileKeyboardReturn {
  // Imago: one visualViewport store (lib/native/keyboard-state), the inset the shell's keyboard
  // frame uses. Classic read body.keyboard-open and --keyboard-height, which only its Capacitor
  // Keyboard listener (useIOSKeyboardInit) wrote; Imago mounts no such listener.
  const { open: isOpen, height } = useSyncExternalStore(subscribeKeyboard, keyboardSnapshot, serverKeyboard);

  // Dismiss keyboard - only works on iOS Capacitor
  const dismiss = useCallback(() => {
    if (typeof window === 'undefined') return;

    // Only attempt dismiss on iOS Capacitor
    if (!isCapacitorApp() || getPlatform() !== 'ios') {
      return;
    }

    // Blur active element as a reliable cross-platform way to dismiss keyboard
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, []);

  // Scroll an input element into view above the keyboard
  const scrollInputIntoView = useCallback((element: HTMLElement) => {
    if (!isOpen || height === 0) return;

    // Use scrollIntoView with a bottom margin for the keyboard
    element.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [isOpen, height]);

  return {
    isOpen,
    height,
    dismiss,
    scrollInputIntoView,
  };
}

/**
 * Non-hook function to dismiss keyboard.
 * Use when you need to dismiss outside of React components.
 */
export function dismissKeyboard(): void {
  if (typeof window === 'undefined') return;

  if (!isCapacitorApp() || getPlatform() !== 'ios') {
    return;
  }

  // Blur active element as a reliable cross-platform way to dismiss keyboard
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

/**
 * Get current keyboard height synchronously.
 * Returns 0 when no on-screen keyboard is up.
 */
export function getKeyboardHeight(): number {
  return readKeyboard().height;
}

/**
 * Check if keyboard is currently open.
 */
export function isKeyboardOpen(): boolean {
  return readKeyboard().open;
}
