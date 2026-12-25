'use client';

import React, { memo, useMemo } from 'react';
import { usePageNavigation } from '@/imago/retained/hooks/usePageNavigation';
import { FileEdit, ExternalLink, Plus, Minus, MoreHorizontal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { isCompactLineDiff, type CompactLineDiff } from '@pagespace/lib/utils/compact-line-diff';
import { stripLineNumbers, markdownToHtml, sanitizeHtmlAllowlist, DIFF_STYLES } from '@/components/ai/shared/chat/tool-calls/content-utils';

export { isCompactLineDiff, type CompactLineDiff };

interface LineDiff {
  type: 'add' | 'remove' | 'unchanged';
  oldLineNum?: number;
  newLineNum?: number;
  content: string;
}

interface ContextualRegion {
  type: 'hunk' | 'collapsed' | 'omitted';
  lines?: LineDiff[];
  skippedCount?: number;
  /** For 'omitted': which side's lines were capped away at tool time. */
  side?: 'removed' | 'added';
}

/**
 * What to diff: a compact capped diff computed when the tool ran (what
 * page-write results store now — CHAT-5), or the full before/after documents
 * that rows written before it carry.
 */
type DiffSource =
  | { diff: CompactLineDiff; oldContent?: never; newContent?: never }
  | { diff?: never; oldContent: string; newContent: string };

type RichDiffRendererProps = DiffSource & {
  /** Page title for display */
  title: string;
  /** Page ID for navigation (optional) */
  pageId?: string;
  /** Summary of changes (e.g., "3 lines replaced") */
  changeSummary?: string;
  /** Maximum height before scrolling (default: 400px) */
  maxHeight?: number;
  /** Additional CSS class */
  className?: string;
  /** Number of context lines to show around changes (default: 3) */
  contextLines?: number;
  /**
   * Draw the lines exactly as they are, in monospace with +/- signs. For a file:
   * page text is rendered as rich text, but code must never be read as markdown.
   */
  plainText?: boolean;
  /** Plain text only. Off when the diff is of a fragment, whose place in the file is not known. */
  showLineNumbers?: boolean;
  /** What happened, beside the title. */
  badge?: string;
};

// Maximum lines for LCS matrix to prevent UI freezing
const MAX_DIFF_LINES = 2000;

/**
 * Compute line-based diff using LCS algorithm
 * Returns array of LineDiff with line numbers and change types
 */
function computeLineDiff(oldText: string, newText: string): LineDiff[] {
  return computeLinesDiff(oldText.split('\n'), newText.split('\n'));
}

function computeLinesDiff(oldLines: string[], newLines: string[]): LineDiff[] {
  const m = oldLines.length;
  const n = newLines.length;

  // Guard: bail out for very large inputs
  if (m > MAX_DIFF_LINES || n > MAX_DIFF_LINES) {
    const result: LineDiff[] = [];
    oldLines.forEach((line, i) => {
      result.push({ type: 'remove', oldLineNum: i + 1, content: line });
    });
    newLines.forEach((line, i) => {
      result.push({ type: 'add', newLineNum: i + 1, content: line });
    });
    return result;
  }

  // Build LCS table for lines
  const lcs: number[][] = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        lcs[i][j] = lcs[i - 1][j - 1] + 1;
      } else {
        lcs[i][j] = Math.max(lcs[i - 1][j], lcs[i][j - 1]);
      }
    }
  }

  // Backtrack to find line diff
  let i = m, j = n;
  const result: LineDiff[] = [];

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.unshift({
        type: 'unchanged',
        oldLineNum: i,
        newLineNum: j,
        content: oldLines[i - 1]
      });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || lcs[i][j - 1] >= lcs[i - 1][j])) {
      result.unshift({
        type: 'add',
        newLineNum: j,
        content: newLines[j - 1]
      });
      j--;
    } else if (i > 0) {
      result.unshift({
        type: 'remove',
        oldLineNum: i,
        content: oldLines[i - 1]
      });
      i--;
    }
  }

  return result;
}

/**
 * Extract contextual regions (hunks) from line diff
 * Groups changes with surrounding context lines, merges overlapping hunks
 */
function extractContextualRegions(
  lineDiff: LineDiff[],
  contextLines: number
): ContextualRegion[] {
  if (lineDiff.length === 0) return [];

  // Find indices of changed lines
  const changedIndices: number[] = [];
  lineDiff.forEach((line, idx) => {
    if (line.type !== 'unchanged') {
      changedIndices.push(idx);
    }
  });

  // If no changes, show collapsed indicator for entire document
  if (changedIndices.length === 0) {
    return lineDiff.length > 0
      ? [{ type: 'collapsed', skippedCount: lineDiff.length }]
      : [];
  }

  // Build ranges with context (start, end inclusive)
  const ranges: Array<{ start: number; end: number }> = [];

  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lineDiff.length - 1, idx + contextLines);

    // Try to merge with previous range if overlapping or adjacent
    const lastRange = ranges[ranges.length - 1];
    if (lastRange && start <= lastRange.end + 1) {
      lastRange.end = Math.max(lastRange.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  // Convert ranges to regions with collapsed indicators
  const regions: ContextualRegion[] = [];
  let lastEnd = -1;

  for (const range of ranges) {
    // Add collapsed indicator for skipped lines before this range
    const skippedBefore = range.start - lastEnd - 1;
    if (skippedBefore > 0) {
      regions.push({ type: 'collapsed', skippedCount: skippedBefore });
    }

    // Add the hunk
    regions.push({
      type: 'hunk',
      lines: lineDiff.slice(range.start, range.end + 1)
    });

    lastEnd = range.end;
  }

  // Add collapsed indicator for remaining lines after last range
  const skippedAfter = lineDiff.length - 1 - lastEnd;
  if (skippedAfter > 0) {
    regions.push({ type: 'collapsed', skippedCount: skippedAfter });
  }

  return regions;
}

/**
 * Regions for a compact diff. Its single hunk is the context above, an LCS of
 * the shown removed/added lines (so lines they share still read as unchanged),
 * and the context below; unchanged lines outside the hunk collapse, and lines
 * capped away at tool time are counted, not drawn.
 */
function regionsFromCompactDiff(diff: CompactLineDiff): ContextualRegion[] {
  const regions: ContextualRegion[] = [];
  if (diff.unchangedBefore > 0) regions.push({ type: 'collapsed', skippedCount: diff.unchangedBefore });

  const unchangedFrom = (oldStart: number, newStart: number) => (content: string, i: number): LineDiff => ({
    type: 'unchanged',
    oldLineNum: oldStart + i,
    newLineNum: newStart + i,
    content,
  });
  // Everything above the change is the same on both sides, so both count from the same line.
  const shift = diff.startLine + diff.before.length - 1;
  const changed = [
    ...diff.before.map(unchangedFrom(diff.startLine, diff.startLine)),
    ...computeLinesDiff(diff.removed, diff.added).map((line) => ({
      ...line,
      ...(line.oldLineNum !== undefined && { oldLineNum: line.oldLineNum + shift }),
      ...(line.newLineNum !== undefined && { newLineNum: line.newLineNum + shift }),
    })),
  ];
  const below = diff.unchangedAfter + diff.after.length;
  const after = diff.after.map(unchangedFrom(diff.oldLineCount - below + 1, diff.newLineCount - below + 1));
  const omittedRemoved = diff.removedCount - diff.removed.length;
  const omittedAdded = diff.addedCount - diff.added.length;

  if (omittedRemoved === 0 && omittedAdded === 0) {
    // Nothing was capped away: one hunk, as the full-text diff draws it.
    regions.push({ type: 'hunk', lines: [...changed, ...after] });
  } else {
    // The "not shown" counts sit where the missing lines would have been.
    regions.push({ type: 'hunk', lines: changed });
    if (omittedRemoved > 0) regions.push({ type: 'omitted', side: 'removed', skippedCount: omittedRemoved });
    if (omittedAdded > 0) regions.push({ type: 'omitted', side: 'added', skippedCount: omittedAdded });
    if (after.length > 0) regions.push({ type: 'hunk', lines: after });
  }
  if (diff.unchangedAfter > 0) regions.push({ type: 'collapsed', skippedCount: diff.unchangedAfter });
  return regions;
}

/**
 * How many lines a compact diff's card draws as added and removed (a line both
 * sides share is unchanged), plus the lines capped away at tool time.
 */
function countDrawnLines(diff: CompactLineDiff, regions: ContextualRegion[]) {
  let additions = diff.addedCount - diff.added.length;
  let deletions = diff.removedCount - diff.removed.length;
  for (const line of regions.flatMap((region) => region.lines ?? [])) {
    if (line.type === 'add') additions++;
    if (line.type === 'remove') deletions++;
  }
  return { additions, deletions };
}

/** The same counts for a one-line summary, so it agrees with the card. */
export const compactDiffStats = (diff: CompactLineDiff) => countDrawnLines(diff, regionsFromCompactDiff(diff));

/**
 * RichDiffRenderer - Shows beautiful visual diffs of content changes
 *
 * Features:
 * - Visual diff with green highlights for additions, red for deletions
 * - Renders content as rich text, not code
 * - Clickable header to navigate to the page
 * - Shows change statistics
 * - Uses Tailwind dark mode for proper theme support
 */
export const RichDiffRenderer: React.FC<RichDiffRendererProps> = memo(function RichDiffRenderer({
  title,
  diff,
  oldContent,
  newContent,
  pageId,
  changeSummary,
  maxHeight = 400,
  className,
  contextLines = 3,
  plainText = false,
  showLineNumbers = true,
  badge = 'edited'
}) {
  const { navigateToPage } = usePageNavigation();

  // Process and compute contextual diff
  const { regions, stats } = useMemo(() => {
    if (diff) {
      const compactRegions = regionsFromCompactDiff(diff);
      return { regions: compactRegions, stats: countDrawnLines(diff, compactRegions) };
    }

    // Strip line numbers if present
    const cleanOld = stripLineNumbers(oldContent || '');
    const cleanNew = stripLineNumbers(newContent || '');

    // Compute line-based diff
    const lineDiff = computeLineDiff(cleanOld, cleanNew);

    // Count additions and deletions (by lines)
    let additions = 0;
    let deletions = 0;
    for (const line of lineDiff) {
      if (line.type === 'add') additions++;
      if (line.type === 'remove') deletions++;
    }

    // Extract contextual regions
    const contextualRegions = extractContextualRegions(lineDiff, contextLines);

    return {
      regions: contextualRegions,
      stats: { additions, deletions }
    };
  }, [diff, oldContent, newContent, contextLines]);

  const handleNavigate = () => {
    if (pageId) {
      navigateToPage(pageId);
    }
  };

  // Render a collapsed indicator
  const renderCollapsed = (skippedCount: number, key: string) => (
    <div
      key={key}
      className="flex items-center gap-2 py-1.5 px-3 text-xs text-muted-foreground bg-muted/30 border-y border-dashed border-muted"
    >
      <MoreHorizontal className="h-3 w-3" />
      <span>{skippedCount} unchanged {skippedCount === 1 ? 'line' : 'lines'}</span>
    </div>
  );

  // Render a count of changed lines capped away when the tool ran.
  const renderOmitted = (skippedCount: number, side: 'removed' | 'added', key: string) => (
    <div
      key={key}
      className={cn(
        'flex items-center gap-2 py-1.5 px-3 text-xs border-y border-dashed border-muted',
        side === 'added' ? 'text-green-700 dark:text-green-400' : 'text-red-700 dark:text-red-400'
      )}
    >
      <MoreHorizontal className="h-3 w-3" />
      <span>{skippedCount} more {side} {skippedCount === 1 ? 'line' : 'lines'} not shown</span>
    </div>
  );

  // A file's lines, as they are: one row each, numbered as in the new file
  // (a removed line as in the old one).
  const renderCodeHunk = (lines: LineDiff[], key: string) => (
    <div key={key} className="min-w-max font-mono text-xs leading-5">
      {lines.map((line, i) => (
        <div
          key={`${key}-${i}`}
          data-diff-line={line.type}
          className={cn(
            'flex whitespace-pre pr-3',
            line.type === 'add' && 'bg-green-100 text-green-900 dark:bg-green-900/40 dark:text-green-200',
            line.type === 'remove' && 'bg-red-100 text-red-900 dark:bg-red-900/40 dark:text-red-200'
          )}
        >
          {showLineNumbers && (
            <span className="w-12 shrink-0 select-none pr-2 text-right text-muted-foreground">
              {line.type === 'remove' ? line.oldLineNum : line.newLineNum}
            </span>
          )}
          <span className="w-5 shrink-0 select-none text-center">
            {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
          </span>
          <span>{line.content}</span>
        </div>
      ))}
    </div>
  );

  // Render a hunk with its lines.
  // Groups consecutive lines of the same diff type so multi-line HTML structure is
  // preserved. Without grouping, individual lines (e.g. `<ul>`, `<li>…`, `</ul>`)
  // are sanitized in isolation, producing broken fragments and raw tags.
  const renderHunk = (lines: LineDiff[], key: string) => {
    const groups: Array<{ type: LineDiff['type']; content: string[] }> = [];
    for (const line of lines) {
      const lastGroup = groups[groups.length - 1];
      if (lastGroup && lastGroup.type === line.type) {
        lastGroup.content.push(line.content);
      } else {
        groups.push({ type: line.type, content: [line.content] });
      }
    }

    return (
      <div
        key={key}
        className="max-w-none text-sm leading-relaxed"
      >
        {groups.map((group, groupIdx) => {
          const groupKey = `${key}-group-${groupIdx}`;
          const combined = group.content.join('\n');

          const contentIsHtml = /<[a-z][\s\S]*>/i.test(combined);
          const renderedHtml = contentIsHtml
            ? sanitizeHtmlAllowlist(combined)
            : markdownToHtml(combined);
          const safeHtml = renderedHtml || '&nbsp;';

          const borderClass =
            group.type === 'add'
              ? `border-green-500 ${DIFF_STYLES.add}`
              : group.type === 'remove'
                ? `border-red-500 ${DIFF_STYLES.remove}`
                : 'border-transparent';

          return (
            <div
              key={groupKey}
              className={`pl-2 border-l-2 ${borderClass}`}
              dangerouslySetInnerHTML={{ __html: safeHtml }}
            />
          );
        })}
      </div>
    );
  };

  return (
    <div className={cn("rounded-lg border bg-card overflow-hidden my-2 shadow-sm", className)}>
      {/* Header - clickable to navigate */}
      <button
        type="button"
        onClick={handleNavigate}
        disabled={!pageId}
        className={cn(
          "w-full flex items-center justify-between px-3 py-2 bg-muted/30 border-b transition-colors text-left",
          pageId ? "hover:bg-muted/50" : "cursor-default pointer-events-none"
        )}
      >
        <div className="flex items-center gap-2 overflow-hidden">
          <FileEdit className="h-4 w-4 text-muted-foreground shrink-0" />
          {plainText ? (
            // A long path is cut at its start, so the file's name stays readable.
            <span dir="rtl" className="text-sm font-medium truncate" title={title}><bdi dir="ltr">{title}</bdi></span>
          ) : (
            <span className="text-sm font-medium truncate" title={title}>{title}</span>
          )}
          <span className="text-xs text-muted-foreground bg-muted/50 px-1.5 py-0.5 rounded">
            {badge}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {/* Change stats (now in lines) */}
          <div className="flex items-center gap-1.5 text-xs">
            {stats.additions > 0 && (
              <span className="flex items-center gap-0.5 text-green-600 dark:text-green-400">
                <Plus className="h-3 w-3" />
                {stats.additions}
              </span>
            )}
            {stats.deletions > 0 && (
              <span className="flex items-center gap-0.5 text-red-600 dark:text-red-400">
                <Minus className="h-3 w-3" />
                {stats.deletions}
              </span>
            )}
          </div>
          {pageId && (
            <ExternalLink className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
        </div>
      </button>

      {/* Optional change summary */}
      {changeSummary && (
        <div className="px-3 py-1.5 bg-muted/20 border-b text-xs text-muted-foreground">
          {changeSummary}
        </div>
      )}

      {/* Content with contextual diff */}
      <div
        className="bg-card overflow-auto"
        style={{ maxHeight: `${maxHeight}px` }}
      >
        <div className="text-gray-900 dark:text-gray-100">
          {regions.map((region, idx) => {
            if (region.type === 'collapsed' && region.skippedCount) {
              return renderCollapsed(region.skippedCount, `collapsed-${idx}`);
            }
            if (region.type === 'omitted' && region.skippedCount && region.side) {
              return renderOmitted(region.skippedCount, region.side, `omitted-${idx}`);
            }
            if (region.type === 'hunk' && region.lines) {
              if (plainText) return renderCodeHunk(region.lines, `hunk-${idx}`);
              return (
                <div key={`hunk-${idx}`} className="px-3 py-2">
                  {renderHunk(region.lines, `hunk-${idx}`)}
                </div>
              );
            }
            return null;
          })}
        </div>
      </div>
    </div>
  );
});
