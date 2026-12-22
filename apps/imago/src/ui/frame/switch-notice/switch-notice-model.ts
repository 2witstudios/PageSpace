/** apps/web's route (apps/web/src/app/api/onboarding/switch-notice/route.ts): GET { show }, POST dismisses. */
export const SWITCH_NOTICE = '/api/onboarding/switch-notice';

/** The blog post announcing the switch (apps/marketing, IMX-1.9). */
export const WHATS_NEW_URL = 'https://pagespace.ai/blog/the-new-pagespace';

/** The docs page mapping the old interface's places to their new ones (IMX-1.9). */
export const WHERE_DID_IT_GO_URL = 'https://pagespace.ai/docs/where-did-it-go';

/**
 * Only an explicit `show: true` shows the card. Nothing loaded yet, an error
 * body or anything unexpected shows nothing, so the card never flashes at
 * someone who already dismissed it.
 */
export const showsNotice = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && (body as { readonly show?: unknown }).show === true;
