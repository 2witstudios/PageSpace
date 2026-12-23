import { redirect as nextRedirect, type RedirectType } from 'next/navigation';
import { imagoAddress } from '@pagespace/lib/imago/imago-routes';

/**
 * next/navigation's redirect() for Imago's own paths. Its own module
 * because server components use it: navigation.ts holds client hooks, which a
 * server component may not import.
 */
export function redirect(path: string, type?: RedirectType): never {
  return nextRedirect(imagoAddress(path), type);
}
