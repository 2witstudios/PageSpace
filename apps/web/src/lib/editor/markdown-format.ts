/**
 * Markdown formatting for plain-text composers: what the bold, italic, code and
 * list controls do to a text and its selection. Pure; the field applies the edits.
 */

export type MarkdownFormat = 'bold' | 'italic' | 'code' | 'list';

/** Default-style bindings: `Meta` means the platform command key (see `resolvePlatformBinding`). */
export const FORMAT_BINDINGS: Readonly<Record<MarkdownFormat, string>> = {
  bold: 'Meta+B',
  italic: 'Meta+I',
  code: 'Meta+E',
  list: 'Meta+Shift+L',
};

export interface TextRange {
  start: number;
  end: number;
}

/** Replace `start`–`end` of the original text with `insert`. */
export interface TextEdit extends TextRange {
  insert: string;
}

export interface FormatResult {
  /** Ascending and non-overlapping, in positions of the original text. */
  edits: TextEdit[];
  /** The selection in the formatted text. */
  selection: TextRange;
}

const LIST_ITEM = /^(\s*)([-*+] )/;

/** Where `pos` lands after the edits. An insertion exactly at `pos` moves it only when `after`. */
const mapPosition = (pos: number, edits: readonly TextEdit[], after: boolean): number =>
  edits.reduce((mapped, edit) => {
    if (edit.end <= pos && (after || edit.start < pos)) {
      return mapped + edit.insert.length - (edit.end - edit.start);
    }
    if (edit.start < pos && pos < edit.end) return mapped + edit.start + edit.insert.length - pos;
    return mapped;
  }, pos);

const withSelection = (edits: TextEdit[], { start, end }: TextRange): FormatResult => ({
  edits,
  selection: {
    start: mapPosition(start, edits, true),
    end: mapPosition(end, edits, start === end),
  },
});

const linesIn = (text: string, { start, end }: TextRange): TextRange[] => {
  const lines: TextRange[] = [];
  let from = start;
  for (const line of text.slice(start, end).split('\n')) {
    lines.push({ start: from, end: from + line.length });
    from += line.length + 1;
  }
  return lines;
};

const trimRange = (text: string, { start, end }: TextRange): TextRange => {
  const slice = text.slice(start, end);
  const from = start + (slice.length - slice.trimStart().length);
  return { start: from, end: Math.max(from, start + slice.trimEnd().length) };
};

const remove = (start: number, length: number): TextEdit => ({ start, end: start + length, insert: '' });
const insertAt = (pos: number, insert: string): TextEdit => ({ start: pos, end: pos, insert });

const MARKERS: Readonly<Record<Exclude<MarkdownFormat, 'list'>, readonly string[]>> = {
  bold: ['**'],
  italic: ['_', '*'],
  code: ['`'],
};

/** A lone `*` is italic only in an odd run: `**` is bold and `***` is both. */
const holdsMarker = (run: string, marker: string): boolean =>
  marker === '*' ? (run.match(/\*/g)?.length ?? 0) % 2 === 1 : run.includes(marker);

/** The edits that take the markers off a range, whether they sit just outside it or inside its ends. */
const unwrapEdits = (text: string, { start, end }: TextRange, markers: readonly string[]): TextEdit[] | null => {
  const before = /[*_`]*$/.exec(text.slice(0, start))?.[0] ?? '';
  const after = /^[*_`]*/.exec(text.slice(end))?.[0] ?? '';
  const inner = text.slice(start, end);
  for (const marker of markers) {
    if (holdsMarker(before, marker) && holdsMarker(after, marker)) {
      return [
        remove(start - before.length + before.lastIndexOf(marker), marker.length),
        remove(end + after.indexOf(marker), marker.length),
      ];
    }
    const body = inner.slice(marker.length, -marker.length);
    if (body && inner.startsWith(marker) && inner.endsWith(marker) && !body.includes(marker)) {
      return [remove(start, marker.length), remove(end - marker.length, marker.length)];
    }
  }
  return null;
};

const formatInline = (text: string, selection: TextRange, format: Exclude<MarkdownFormat, 'list'>): FormatResult => {
  const markers = MARKERS[format];
  const segments = linesIn(text, selection)
    .map((line) => {
      // Emphasis goes inside a list item, not around its bullet.
      const bullet = LIST_ITEM.exec(text.slice(line.start, line.end))?.[0].length ?? 0;
      const atLineStart = line.start === 0 || text[line.start - 1] === '\n';
      return trimRange(text, { start: line.start + (atLineStart ? bullet : 0), end: line.end });
    })
    .filter((segment) => segment.end > segment.start);

  if (segments.length === 0) {
    const caret = selection.end;
    const unwrapped = unwrapEdits(text, { start: caret, end: caret }, markers);
    if (unwrapped) return withSelection(unwrapped, { start: caret, end: caret });
    // Pressed again at the end of formatted text: step out of it.
    const closing = markers.find((marker) => text.startsWith(marker, caret));
    if (closing && /\S/.test(text[caret - 1] ?? '')) {
      return { edits: [], selection: { start: caret + closing.length, end: caret + closing.length } };
    }
    const inside = caret + markers[0].length;
    return { edits: [insertAt(caret, markers[0] + markers[0])], selection: { start: inside, end: inside } };
  }

  const range = { start: segments[0].start, end: segments[segments.length - 1].end };

  if (format === 'code' && text.slice(range.start, range.end).includes('\n')) {
    const lineStart = text.lastIndexOf('\n', range.start - 1) + 1;
    const nextBreak = text.indexOf('\n', range.end);
    const block = { start: range.start === 0 ? 0 : lineStart, end: nextBreak === -1 ? text.length : nextBreak };
    const fenced = text.slice(0, block.start).endsWith('```\n') && text.startsWith('\n```', block.end);
    return withSelection(
      fenced
        ? [remove(block.start - 4, 4), remove(block.end, 4)]
        : [insertAt(block.start, '```\n'), insertAt(block.end, '\n```')],
      block,
    );
  }

  const unwraps = segments.map((segment) => unwrapEdits(text, segment, markers));
  if (unwraps.every((edits) => edits !== null)) return withSelection(unwraps.flat(), range);

  return withSelection(
    segments.flatMap((segment, index) => {
      if (unwraps[index]) return [];
      // `_` does nothing in the middle of a word; `*` does.
      const inWord = /\w/.test(text[segment.start - 1] ?? '') || /\w/.test(text[segment.end] ?? '');
      const marker = format === 'italic' && inWord ? '*' : markers[0];
      return [insertAt(segment.start, marker), insertAt(segment.end, marker)];
    }),
    range,
  );
};

const formatList = (text: string, { start, end }: TextRange): FormatResult => {
  // A selection that ends just after a line break doesn't reach into the next line.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const nextBreak = text.indexOf('\n', last);
  const block = {
    start: start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1,
    end: nextBreak === -1 ? text.length : nextBreak,
  };
  const all = linesIn(text, block);
  const filled = all.filter((line) => text.slice(line.start, line.end).trim() !== '');
  const lines = (filled.length > 0 ? filled : all.slice(0, 1)).map((line) => {
    const content = text.slice(line.start, line.end);
    const indent = content.length - content.trimStart().length;
    return { at: line.start + indent, listed: LIST_ITEM.test(content) };
  });
  const edits = lines.every((line) => line.listed)
    ? lines.map((line) => remove(line.at, 2))
    : lines.filter((line) => !line.listed).map((line) => insertAt(line.at, '- '));
  return withSelection(edits, { start, end: last });
};

/** Toggle a format on the selection, or at the caret when nothing is selected. */
export const formatMarkdown = (text: string, selection: TextRange, format: MarkdownFormat): FormatResult =>
  format === 'list' ? formatList(text, selection) : formatInline(text, selection, format);

/** The same change as one replacement, so it is one step to undo. */
export const mergeEdits = (text: string, edits: readonly TextEdit[]): TextEdit[] => {
  if (edits.length < 2) return [...edits];
  const start = edits[0].start;
  const end = edits[edits.length - 1].end;
  let insert = '';
  let from = start;
  for (const edit of edits) {
    insert += text.slice(from, edit.start) + edit.insert;
    from = edit.end;
  }
  return [{ start, end, insert }];
};
