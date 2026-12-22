import type { AnchorHTMLAttributes } from 'react';

/**
 * A link out of a sign-in or edge page into the signed-in app, loaded as a full page (a
 * plain anchor, not Next's Link) so web's middleware sees the document request and can
 * forward /dashboard to Imago where it is served. A soft navigation is invisible to it:
 * Next strips the RSC header before middleware runs. See landSignedIn.
 */
export function FullPageLink(props: AnchorHTMLAttributes<HTMLAnchorElement> & { readonly href: string }) {
  return <a {...props} />;
}
