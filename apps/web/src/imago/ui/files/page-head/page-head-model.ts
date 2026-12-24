import type { PageTypeValue } from '@pagespace/lib/utils/enums';
import { fileHref } from '../create-file/create-file';

export type Crumb = {
  readonly id: string;
  readonly label: string;
  readonly current: boolean;
  /** Where a parent opens; null for the page itself, or before its drive is known. */
  readonly href: string | null;
};

/**
 * The page head's path (SPEC v3.3: "Launch › Q4 Launch Plan", the last step the page). The
 * trail must end at this page, so a stale one never names the wrong place. Each parent links
 * to its own page in the drive (IMX-6.11), as classic's breadcrumbs do.
 */
export const crumbsOf = (
  trail: readonly { readonly id: string; readonly title: string }[] | undefined,
  pageId: string,
  type: PageTypeValue | null,
  driveId: string | null = null,
): readonly Crumb[] => {
  if (trail === undefined || trail.at(-1)?.id !== pageId) return [];
  return trail.map((step, index) => {
    const current = index === trail.length - 1;
    return {
      id: step.id,
      label: current && type === 'CHANNEL' ? `#${step.title}` : step.title,
      current,
      href: current || driveId === null ? null : fileHref(driveId, step.id),
    };
  });
};

/** Presence avatars appear only on pages people edit together (SPEC v3). */
export const isCollaborative = (type: string): boolean =>
  ['DOCUMENT', 'SHEET', 'CODE', 'CANVAS', 'TASK_LIST', 'CHANNEL'].includes(type);

/** The drive a page belongs to, from GET /api/pages/[pageId]; null until the page loads. */
export const driveIdOf = (body: unknown): string | null => {
  if (typeof body !== 'object' || body === null) return null;
  const { driveId } = body as { readonly driveId?: unknown };
  return typeof driveId === 'string' ? driveId : null;
};
