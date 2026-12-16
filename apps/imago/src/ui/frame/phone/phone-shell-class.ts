/**
 * The phone fills the dynamic viewport (100dvh follows iOS Safari's URL bar) on the page ground,
 * inset from the notch and status bar; the screen scrolls, the frame never does. 100dvh does not
 * follow the on-screen keyboard, so while one is up the shell sizes the frame to the visible part
 * of the screen inline (usePhoneKeyboardFrame); `relative` lets that inline `top` follow a pan.
 */
export const phoneShellClass = 'phone-safe-frame relative flex h-dvh w-full overflow-hidden bg-background';

/**
 * The one screen, to the bottom edge: nothing sits under it, so each screen keeps its own composer
 * or scroll end clear of the home indicator.
 */
export const phoneMainClass = 'isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden';
