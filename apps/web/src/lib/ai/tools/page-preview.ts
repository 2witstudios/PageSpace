import { PageType, type PagePreview } from '@pagespace/lib/client-safe';
import { load } from 'cheerio';

const EXCERPT_LENGTH = 1000;

function extractHtmlText(content: string): string {
  const $ = load(content, {}, false);
  $('script, style, template, noscript').remove();
  $('br').replaceWith('\n');
  $('p, div, li, h1, h2, h3, h4, h5, h6, tr, blockquote').before('\n').after('\n');
  return $.root().text();
}

export function makePagePreview(
  page: Pick<PagePreview, 'id' | 'driveId' | 'title' | 'type'> & {
    content: string | null;
    contentMode: string | null;
    contentClipped: boolean | null;
  },
  task: PagePreview['task'],
  children: PagePreview['children'],
): PagePreview {
  const { id, driveId, title, type, content, contentMode, contentClipped } = page;
  const hasExcerpt = type === PageType.DOCUMENT || type === PageType.TASK_LIST;
  const text = hasExcerpt && content
    ? (contentMode === 'markdown' ? content : extractHtmlText(content)).trim()
    : '';

  return {
    id, driveId, title, type,
    excerpt: text.slice(0, EXCERPT_LENGTH) || null,
    hasMore: hasExcerpt && (contentClipped === true || text.length > EXCERPT_LENGTH),
    task, children,
  };
}
