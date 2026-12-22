import { redirect as nextRedirect, type RedirectType } from 'next/navigation';
import { withBasePath } from './base-path';

/**
 * next/navigation's redirect() for Imago's mount-relative paths. Its own module
 * because server components use it: navigation.ts holds client hooks, which a
 * server component may not import.
 */
export function redirect(path: string, type?: RedirectType): never {
  return nextRedirect(withBasePath(path), type);
}
