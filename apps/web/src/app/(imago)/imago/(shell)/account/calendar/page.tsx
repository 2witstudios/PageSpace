import { redirectToHomeSection } from '@/imago/lib/home-section';
import type { SearchParams } from '@/imago/lib/home-section-path';

/** Moved to Home, the dashboard: an old link lands on Home's calendar. */
export default async function Page({ searchParams }: { searchParams: Promise<SearchParams> }): Promise<never> {
  return redirectToHomeSection('calendar', searchParams);
}
