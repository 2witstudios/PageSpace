/**
 * Ending the live browsers still signed in with a login (review #3054). A sign-out, a revoke, an edit, a detach or a
 * settings change ends the saved copy in the plane AND the sign-in held by any browser this process runs — before the
 * action returns, so the agent's next action is no longer signed in.
 *
 * The account authority is built without the browser tools (they may not be configured), so the browser runtime
 * registers its session client here when it builds one. A process that never built one runs no browser: nothing to end.
 */
/** The login whose sign-ins end, in the browsers of one person (or, null, of anyone). */
export type EndLiveSignIns = (input: { readonly loginAccountId: string; readonly userId: string | null }) => Promise<void>;

let registered: EndLiveSignIns | null = null;

export function registerLiveBrowserSignOut(end: EndLiveSignIns): void {
  registered = end;
}

export const endLiveSignIns: EndLiveSignIns = async (input) => {
  if (registered !== null) await registered(input);
};
