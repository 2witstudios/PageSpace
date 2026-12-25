import { redirect } from '@/imago/routing/redirect';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { keepSignInMarker } from '@/imago/lib/auth/sign-in-marker';
import { homeSectionPath, type HomeSection, type SearchParams } from './home-section-path';

/**
 * Sends an old /account/<section> link (a bookmark, a retained screen's /dashboard/<section> link)
 * on to that section in All drives with its query. With no Home drive
 * yet it goes to the root, which knows where such a viewer belongs.
 */
export async function redirectToHomeSection(section: HomeSection, searchParams: Promise<SearchParams>): Promise<never> {
  const viewer = await getViewer();
  const home = await getHomeDrive(viewer.userId);
  const query = await searchParams;
  redirect(home ? homeSectionPath(home.id, section, query) : keepSignInMarker('/', query));
}
