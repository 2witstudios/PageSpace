/**
 * Which of the two desktop apps started a sign-in. Recorded on the server with the sign-in
 * token and its exchange code. A stored value is only ever compared with the web app's fixed
 * list (`apps/web/src/lib/auth/desktop-shell.ts`), which owns the scheme each app opens with.
 */
export type DesktopAppShell = 'pagespace' | 'coder';
