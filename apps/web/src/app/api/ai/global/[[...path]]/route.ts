import { clientOutdated } from '@/lib/http/client-outdated';

/**
 * Addresses the app no longer has. Only a page or app opened before that still calls them, so every one answers with
 * what such a client understands: reload. No sign-in is asked for and nothing is read.
 */
const outdated = () => clientOutdated();

export { outdated as GET, outdated as POST, outdated as PUT, outdated as PATCH, outdated as DELETE };
