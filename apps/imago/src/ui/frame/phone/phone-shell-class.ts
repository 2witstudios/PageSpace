/**
 * The phone fills the dynamic viewport (100dvh follows iOS Safari's URL bar) on the page ground,
 * inset from the notch and status bar; the screen scrolls, the frame never does.
 */
export const phoneShellClass = 'phone-safe-frame relative flex h-dvh w-full flex-col overflow-hidden bg-background';

/**
 * The one screen, to the bottom edge: nothing sits under it, so each screen keeps its own composer
 * or scroll end clear of the home indicator.
 */
export const phoneMainClass = 'flex min-h-0 flex-1 flex-col';
