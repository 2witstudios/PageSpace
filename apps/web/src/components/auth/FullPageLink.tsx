import type { AnchorHTMLAttributes } from 'react';

/**
 * A link out of a sign-in or edge page into the signed-in app, loaded as a full page (a
 * plain anchor, not Next's Link) because Imago has its own root layout. See landSignedIn.
 */
export function FullPageLink(props: AnchorHTMLAttributes<HTMLAnchorElement> & { readonly href: string }) {
  return <a {...props} />;
}
