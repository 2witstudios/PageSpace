/** What a finished sign-in puts on the address it returns to (`?auth=success`). */
export const SIGN_IN_MARKER = 'auth';

type Query = Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * `path` with the sign-in marker of the request it answers. A page that redirects must pass it on:
 * iOS leaves an address carrying it in the browser (apple-app-site-association), and judges every
 * hop of a redirect, so dropping it would move a sign-in begun in Safari into the app.
 */
export function keepSignInMarker(path: string, query: Query): string {
  if (query[SIGN_IN_MARKER] !== 'success') return path;
  return `${path}${path.includes('?') ? '&' : '?'}${SIGN_IN_MARKER}=success`;
}
