/**
 * The two desktop apps, one of which starts a desktop sign-in. This is the only list of them:
 * a stored or sent value counts only if it is in here. The scheme each one opens with is in the
 * web app (`apps/web/src/lib/auth/desktop-shell.ts`), which must name one for every app listed.
 */
export const DESKTOP_APP_SHELLS = ['pagespace', 'coder'] as const;

export type DesktopAppShell = (typeof DESKTOP_APP_SHELLS)[number];
