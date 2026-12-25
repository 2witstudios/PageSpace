/**
 * Hides what the form fields of a page hold in a browser snapshot (Playwright's
 * `ariaSnapshot({ mode: 'ai' })`). A snapshot has every field's value, passwords
 * included, and does not say which field is one, so no value shows.
 *
 * The value is not only on the field's own line. Playwright also puts it into
 * the NAME of what stands around the field: `row "Password hunter2"`. So the
 * values are collected first, and then removed wherever they appear.
 */

const HIDDEN = '[hidden]';
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/** `- role "name" [attribute]: text`. A line that needs it has everything before the colon in single quotes. */
const LINE_RE = /^(\s*- )(?:'((?:[^']|'')*)'|((?:"(?:[^"\\]|\\.)*"|[^":]|:(?! |$))*))(?::(?: (.*))?)?$/;
const HEAD_RE = /^([/\w-]+)(?: ("(?:[^"\\]|\\.)*"))?(.*)$/;

interface SnapshotLine {
  indent: number;
  start: string;
  isQuoted: boolean;
  role: string;
  name?: string;
  rest: string;
  hasColon: boolean;
  text?: string;
}

/** Quoted text as it reads on the page, on one line, as Playwright writes names. */
const decode = (written: string): string => {
  let plain = written;
  if (written.startsWith('"')) {
    try {
      plain = String(JSON.parse(written));
    } catch {
      plain = written.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');
    }
  }
  return plain.replace(/\s+/g, ' ').trim();
};

function parseLine(line: string): SnapshotLine | null {
  const match = LINE_RE.exec(line);
  if (match === null) return null;
  const head = HEAD_RE.exec(match[2] === undefined ? match[3] : match[2].replace(/''/g, "'"));
  if (head === null) return null;
  const [, start, quoted, , text] = match;
  return {
    indent: line.length - line.trimStart().length,
    start,
    isQuoted: quoted !== undefined,
    role: head[1],
    name: head[2],
    rest: head[3],
    hasColon: line.length > start.length + (quoted === undefined ? match[3].length : quoted.length + 2),
    text: text === '' ? undefined : text,
  };
}

const writeLine = ({ start, isQuoted, role, name, rest, hasColon, text }: SnapshotLine): string => {
  const head = `${role}${name === undefined ? '' : ` ${name}`}${rest}`;
  return `${start}${isQuoted ? `'${head.replace(/'/g, "''")}'` : head}${hasColon ? ':' : ''}${text === undefined ? '' : ` ${text}`}`;
};

/** A value this short is also part of ordinary words and numbers, so it counts only on its own. */
const SHORT_VALUE = 4;

const remover = (values: Set<string>): ((written: string) => string) => {
  // Longest first, so a value inside another leaves no rest of it.
  const known = [...values].filter(Boolean).sort((a, b) => b.length - a.length)
    .map((value) => ({ value, alone: value.length < SHORT_VALUE ? new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu') : null }));
  return (written) => {
    const plain = decode(written);
    let shown = plain;
    for (const { value, alone } of known) {
      if (shown.includes(value)) shown = alone === null ? shown.replaceAll(value, HIDDEN) : shown.replace(alone, HIDDEN);
    }
    if (shown === plain) return written;
    return written.startsWith('"') ? JSON.stringify(shown) : shown;
  };
};

/** Lines before a cut whose names go: a field right after them may be what they name. */
const LINES_NEAR_CUT = 3;

export function hideFieldValues(snapshot: string, isTruncated = false): string {
  const raw = snapshot.split('\n');
  // The last line of a cut snapshot may stop inside a name.
  if (isTruncated) raw.pop();
  const values = new Set<string>();
  let fieldIndent = -1;

  const lines = raw.map((line): SnapshotLine | string => {
    const parsed = parseLine(line);
    const indent = line.length - line.trimStart().length;
    if (indent <= fieldIndent) fieldIndent = -1;
    const isInField = fieldIndent !== -1;
    if (parsed === null) return isInField ? `${' '.repeat(indent)}- ${HIDDEN}` : line;
    const isField = FIELD_ROLES.has(parsed.role);
    if (isField && !isInField) fieldIndent = indent;
    if (parsed.role === '/placeholder' || (!isField && !isInField)) return parsed;
    if (parsed.text !== undefined) {
      values.add(decode(parsed.text));
      parsed.text = HIDDEN;
    }
    // What a rich text holds is named too: `link "…"`. The options of a list are its choices, not a value.
    if (isInField && parsed.name !== undefined && parsed.role !== 'option') {
      values.add(decode(parsed.name));
      parsed.name = `"${HIDDEN}"`;
    }
    return parsed;
  });

  if (isTruncated) {
    // Whatever is still open at the cut may be named after a field that was cut off.
    let open = Infinity;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (typeof line === 'string') continue;
      if ((line.indent < open || i >= lines.length - LINES_NEAR_CUT) && line.name !== undefined) line.name = `"${HIDDEN}"`;
      open = Math.min(open, line.indent);
    }
  }

  const remove = remover(values);
  return lines.map((line) => {
    if (typeof line === 'string') return values.size > 0 ? remove(line) : line;
    const text = line.text === undefined || line.text === HIDDEN || line.role === '/placeholder' ? line.text : remove(line.text);
    return writeLine({ ...line, name: line.name === undefined ? undefined : remove(line.name), text });
  }).join('\n');
}
