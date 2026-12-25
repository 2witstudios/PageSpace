import { describe, expect, it } from 'vitest';
import { ancestorTitles, displayPath, searchablePath } from '../ancestor-path';

const page = (id: string, parentId: string | null) => ({ id, title: id.toUpperCase(), parentId });
const tree = (...rows: ReturnType<typeof page>[]) => {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return (id: string) => byId.get(id);
};

describe('ancestorTitles', () => {
  it('keeps the place of an ancestor the reader cannot open, without its title', async () => {
    const titles = await ancestorTitles(page('c', 'b'), tree(page('a', null), page('b', 'a')), ({ id }) => id !== 'b');

    expect(titles).toEqual(['A', null, 'C']);
    expect(displayPath(titles)).toBe('A/…/C');
    expect(searchablePath(titles)).toBe('A/C');
  });

  it('stops at a parent that is not there', async () => {
    expect(await ancestorTitles(page('c', 'gone'), tree(), () => true)).toEqual(['C']);
  });

  it('stops at a cycle', async () => {
    expect(await ancestorTitles(page('a', 'b'), tree(page('a', 'b'), page('b', 'a')), () => true)).toEqual(['B', 'A']);
  });
});
