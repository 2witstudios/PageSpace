import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { FileNode } from '../file-model/file-node';
import { PAGE_DRAG_TYPE, canDropInto, draggedIdsFor, findNode, rowKeyIntent } from './page-rows-model';

const key = (k: string, mods: Partial<{ shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) =>
  rowKeyIntent({ key: k, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...mods });

const page = (id: string, children?: readonly FileNode[]): FileNode => ({
  id,
  name: id,
  kind: children === undefined ? 'page' : 'folder',
  pageType: children === undefined ? 'DOCUMENT' : 'FOLDER',
  ...(children === undefined ? {} : { children }),
});

// work › launch › brief; archive; notes (a document)
const TREE: readonly FileNode[] = [page('work', [page('launch', [page('brief')])]), page('archive', []), page('notes')];

describe('rowKeyIntent() (IMX-6.9)', () => {
  test('the keys a focused row answers', () => {
    assert({
      given: 'the arrows, Home, End, F2 and Delete on a focused row',
      should: 'move, rename and trash',
      actual: [key('ArrowDown'), key('ArrowUp'), key('Home'), key('End'), key('F2'), key('Delete')],
      expected: ['next', 'prev', 'first', 'last', 'rename', 'trash'],
    });
  });

  test('keys it leaves alone', () => {
    assert({
      given: 'a letter, Enter, Shift+F10 and a modified arrow',
      should: 'leave them to the link, the menu and the browser',
      actual: [key('a'), key('Enter'), key('F10', { shiftKey: true }), key('ArrowDown', { altKey: true }), key('Delete', { metaKey: true })],
      expected: [null, null, null, null, null],
    });
  });
});

describe('draggedIdsFor() (IMX-6.9)', () => {
  test('a selected row drags the whole selection; another drags itself', () => {
    assert({
      given: 'a selection of brief and notes',
      should: 'drag both from brief, and archive alone from archive',
      actual: [draggedIdsFor('brief', ['brief', 'notes']), draggedIdsFor('archive', ['brief', 'notes'])],
      expected: [['brief', 'notes'], ['archive']],
    });
  });
});

describe('canDropInto() (IMX-6.9)', () => {
  test('pages drop onto a folder', () => {
    assert({
      given: 'notes dragged onto archive',
      should: 'move it there',
      actual: canDropInto(TREE, page('archive', []), ['notes']),
      expected: true,
    });
  });

  test('where a drop would make no sense', () => {
    assert({
      given: 'a drop onto a document, onto a dragged folder itself, into a folder inside the dragged one, and with nothing dragged',
      should: 'refuse each',
      actual: [
        canDropInto(TREE, page('notes'), ['archive']),
        canDropInto(TREE, page('archive', []), ['archive']),
        canDropInto(TREE, page('launch', [page('brief')]), ['work']),
        canDropInto(TREE, page('archive', []), []),
      ],
      expected: [false, false, false, false],
    });
  });

  test('the drag type', () => {
    assert({
      given: 'the page drag',
      should: 'carry its own media type, never Files',
      actual: PAGE_DRAG_TYPE,
      expected: 'application/x-pagespace-pages',
    });
  });
});

describe('findNode()', () => {
  test('a page at any depth, or none', () => {
    assert({
      given: 'a page two folders down and an id the tree lacks',
      should: 'find the first and not the second',
      actual: [findNode(TREE, 'brief')?.id, findNode(TREE, 'gone')],
      expected: ['brief', undefined],
    });
  });
});
