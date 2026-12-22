import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { TreePage } from '@/imago/retained/hooks/usePageTree';
import { positionAt, stepMove } from './page-tree-move';

const page = (id: string, position: number, children: TreePage[] = []): TreePage =>
  ({ id, title: id, position, children }) as unknown as TreePage;

const tree: TreePage[] = [
  page('a', 1),
  page('b', 2, [page('b1', 1), page('b2', 2), page('b3', 3)]),
  page('c', 3),
];

describe('positionAt', () => {
  test('where a page lands among its siblings', () => {
    const siblings = [{ position: 2 }, { position: 4 }];
    assert({
      given: 'no siblings, the start, between two, and the end',
      should: 'be 1, half the first, the midpoint, and one past the last',
      actual: [positionAt([], 0), positionAt(siblings, 0), positionAt(siblings, 1), positionAt(siblings, 2)],
      expected: [1, 1, 3, 5],
    });
  });
});

describe('stepMove', () => {
  test('Move up and Move down keep the parent and land past one neighbour', () => {
    assert({
      given: 'the middle child moved up, and moved down',
      should: 'land before its previous sibling, or after its next one, under the same parent',
      actual: [stepMove(tree, 'b2', 'up'), stepMove(tree, 'b2', 'down')],
      expected: [
        { pageId: 'b2', newParentId: 'b', newPosition: 0.5 },
        { pageId: 'b2', newParentId: 'b', newPosition: 4 },
      ],
    });
  });

  test('a root page moves among the roots', () => {
    assert({
      given: 'the last root page moved up',
      should: 'land between the first and second roots, with no parent',
      actual: stepMove(tree, 'c', 'up'),
      expected: { pageId: 'c', newParentId: null, newPosition: 1.5 },
    });
  });

  test('nowhere to go', () => {
    assert({
      given: 'the first sibling moved up, the last moved down, and a page that is not in the tree',
      should: 'move nothing',
      actual: [stepMove(tree, 'b1', 'up'), stepMove(tree, 'b3', 'down'), stepMove(tree, 'zz', 'up')],
      expected: [null, null, null],
    });
  });
});
