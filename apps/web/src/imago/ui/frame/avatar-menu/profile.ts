/** apps/web's profile route (apps/web/src/app/api/auth/me/route.ts). */
export const ME = '/api/auth/me';

export type Profile = {
  readonly name: string | null;
  readonly email: string | null;
  readonly image: string | null;
  /**
   * A person's email is unverified and the server can send them the email that verifies it. False
   * until the profile loads, for an AI agent (it has no inbox), and where no email can be sent.
   */
  readonly mustVerifyEmail: boolean;
  /** Set for an AI agent account: whether a human has claimed it, and so pays for its AI usage. */
  readonly agent: { readonly claimed: boolean } | null;
};

/**
 * The name, email, picture, verification state and agent status from /api/auth/me. The route already drops
 * external pictures; anything but a same-origin path is dropped here too, so the avatar never
 * loads from another origin.
 */
export const profileFrom = (body: unknown): Profile => {
  if (typeof body !== 'object' || body === null) return { name: null, email: null, image: null, mustVerifyEmail: false, agent: null };
  const { name, email, image, emailVerified, canSendVerificationEmail, accountType, agent } = body as {
    readonly name?: unknown;
    readonly email?: unknown;
    readonly image?: unknown;
    readonly emailVerified?: unknown;
    readonly canSendVerificationEmail?: unknown;
    readonly accountType?: unknown;
    readonly agent?: { readonly ownerUserId?: unknown } | null;
  };
  const isAgent = accountType === 'agent';
  return {
    name: typeof name === 'string' && name.trim() !== '' ? name : null,
    email: typeof email === 'string' && email.trim() !== '' ? email : null,
    image: typeof image === 'string' && image.startsWith('/') && !image.startsWith('//') ? image : null,
    // The route sends when the email was verified, or null while it is not.
    mustVerifyEmail: !isAgent && emailVerified === null && canSendVerificationEmail === true,
    agent: isAgent ? { claimed: typeof agent?.ownerUserId === 'string' } : null,
  };
};
