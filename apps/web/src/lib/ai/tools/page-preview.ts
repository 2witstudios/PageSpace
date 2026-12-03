import { PageType, type PagePreview } from '@pagespace/lib/client-safe';
import { decodeHTML as decode } from 'entities';

const EXCERPT_LENGTH = 1000;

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
  const text = !hasExcerpt ? '' : (contentMode === 'markdown' ? content ?? '' : decode(
    (content ?? '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi, '')
      .replace(/<\/?(?:p|div|li|br|h[1-6]|tr|blockquote)\b[^>]*>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )).trim();

  return {
    id, driveId, title, type,
    excerpt: text.slice(0, EXCERPT_LENGTH) || null,
    hasMore: hasExcerpt && (contentClipped === true || text.length > EXCERPT_LENGTH),
    task, children,
  };
}
