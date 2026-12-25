/**
 * How a page's place in the tree reads to someone who can't open every page above it: the ancestor keeps its place as
 * an unnamed placeholder. One rule for breadcrumbs, the drive tree and search paths.
 */

/** What stands for an ancestor the reader can't open. */
export const UNNAMED_PAGE_TITLE = '…';

type Link = { readonly id: string; readonly title: string; readonly parentId: string | null };

/** Titles from the top of the tree down to the page; null for a page the reader can't open. */
export type AncestorTitles = ReadonlyArray<string | null>;

/**
 * Walk up from `page`, which the reader has already been found able to open. The walk ends at a parent `findParent`
 * doesn't return, and at a cycle.
 */
export async function ancestorTitles<P extends Link>(
  page: P,
  findParent: (id: string) => P | undefined | Promise<P | undefined>,
  canView: (page: P) => boolean | Promise<boolean>,
): Promise<AncestorTitles> {
  const titles: Array<string | null> = [page.title];
  const seen = new Set([page.id]);
  let parentId = page.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = await findParent(parentId);
    if (!parent) break;
    titles.unshift((await canView(parent)) ? parent.title : null);
    parentId = parent.parentId;
  }
  return titles;
}

/** The path to show: a placeholder where the reader can't open the page. */
export const displayPath = (titles: AncestorTitles): string => titles.map((title) => title ?? UNNAMED_PAGE_TITLE).join('/');

/** The path to match a search pattern against: only the pages the reader can open. */
export const searchablePath = (titles: AncestorTitles): string => titles.filter((title) => title !== null).join('/');
