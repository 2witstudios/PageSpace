import { describe, expect, it } from 'vitest';
import { formatMarkdown, mergeEdits, type MarkdownFormat } from '../markdown-format';

/** `[` and `]` mark the selection; a lone `|` marks the caret. */
const run = (marked: string, format: MarkdownFormat): string => {
  const caret = marked.indexOf('|');
  const start = caret >= 0 ? caret : marked.indexOf('[');
  const end = caret >= 0 ? caret : marked.indexOf(']') - 1;
  const text = marked.replace(/[[\]|]/g, '');
  const { edits, selection } = formatMarkdown(text, { start, end }, format);
  const [edit] = mergeEdits(text, edits);
  const out = edit ? text.slice(0, edit.start) + edit.insert + text.slice(edit.end) : text;
  return selection.start === selection.end
    ? `${out.slice(0, selection.start)}|${out.slice(selection.start)}`
    : `${out.slice(0, selection.start)}[${out.slice(selection.start, selection.end)}]${out.slice(selection.end)}`;
};

describe('formatMarkdown', () => {
  it.each<[string, MarkdownFormat, string, string]>([
    ['wraps the selection', 'bold', 'say [hello] there', 'say **[hello]** there'],
    ['keeps outer spaces out of the markers', 'bold', 'say[ hello ]there', 'say **[hello]** there'],
    ['unwraps markers around the selection', 'bold', 'say **[hello]** there', 'say [hello] there'],
    ['unwraps markers inside the selection', 'bold', 'say [**hello**] there', 'say [hello] there'],
    ['does not unwrap two separate bold runs', 'code', '[**a** and **b**]', '`[**a** and **b**]`'],
    ['adds italic inside bold', 'italic', '**[hello]**', '**_[hello]_**'],
    ['removes bold around italic', 'bold', '**_[hello]_**', '_[hello]_'],
    ['uses * for italic inside a word', 'italic', 'un[believ]able', 'un*[believ]*able'],
    ['removes * italic', 'italic', 'un*[believ]*able', 'un[believ]able'],
    ['wraps each line and skips bullets', 'bold', '[- one\n\ntwo]', '- **[one**\n\n**two]**'],
    ['opens a pair at the caret', 'bold', 'hi |', 'hi **|**'],
    ['removes an empty pair', 'bold', 'hi **|**', 'hi |'],
    ['steps out at the end of formatted text', 'bold', 'hi **you|**', 'hi **you**|'],
    ['wraps code', 'code', 'run [ls]', 'run `[ls]`'],
    ['fences several lines of code', 'code', '[a\nb]', '```\n[a\nb]\n```'],
    ['unfences', 'code', '```\n[a\nb]\n```', '[a\nb]'],
    ['lists the caret line', 'list', 'a\nb|c', 'a\n- b|c'],
    ['lists every selected line', 'list', '[a\n- b\nc]', '- [a\n- b\n- c]'],
    ['unlists', 'list', '- [a\n- b]', '[a\nb]'],
    ['starts a list in an empty field', 'list', '|', '- |'],
  ])('%s', (_name, format, input, expected) => {
    expect(run(input, format)).toBe(expected);
  });
});
