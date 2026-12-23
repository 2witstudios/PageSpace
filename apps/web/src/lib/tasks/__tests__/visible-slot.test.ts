import { describe, expect, it } from 'vitest';
import { resolveVisibleSlot } from '../visible-slot';

const peers = ['h1', 'a', 'h2', 'b', 'h3'];
const slot = (index: number, visible: string[], moved = 'new') =>
  resolveVisibleSlot(peers, moved, index, async (ids) => new Set(ids.filter((id) => visible.includes(id))));

describe('resolveVisibleSlot', () => {
  it.each([
    { index: 0, expected: { targetIndex: 1, index: 0 } },
    { index: 1, expected: { targetIndex: 3, index: 1 } },
    { index: 2, expected: { targetIndex: 4, index: 2 } },
    { index: 99, expected: { targetIndex: 4, index: 2 } },
    { index: -1, expected: { targetIndex: 1, index: 0 } },
  ])('should place index $index beside the visible task there', async ({ index, expected }) => {
    expect(await slot(index, ['a', 'b'])).toEqual({ ...expected, unmoved: false });
  });

  it('should leave the moved task out of the count', async () => {
    expect(await slot(1, ['a', 'b'], 'a')).toMatchObject({ targetIndex: 3, index: 1 });
  });

  it.each([{ moved: 'a', index: 0, unmoved: true }, { moved: 'a', index: 1, unmoved: false }, { moved: 'b', index: 9, unmoved: true }])(
    'should tell whether $moved is already at $index', async ({ moved, index, unmoved }) => {
      expect(await slot(index, ['a', 'b'], moved)).toMatchObject({ unmoved });
    });

  it('should keep the index when every task is visible', async () => {
    expect(await slot(3, peers)).toMatchObject({ targetIndex: 3, index: 3 });
  });

  it('should go last when no task is visible', async () => {
    expect(await slot(0, [])).toMatchObject({ targetIndex: 5, index: 0 });
  });
});
