import { describe, it, expect } from 'vitest';
import { treeKeyAction, treeKeyTarget } from '../tree-keyboard';

const leaf = { hasChildren: false, isExpanded: false, isTrashView: false };
const closed = { hasChildren: true, isExpanded: false, isTrashView: false };
const open = { hasChildren: true, isExpanded: true, isTrashView: false };

describe('treeKeyAction', () => {
  it('moves between rows with Up and Down', () => {
    expect(treeKeyAction({ key: 'ArrowDown', shiftKey: false }, leaf)).toBe('next');
    expect(treeKeyAction({ key: 'ArrowUp', shiftKey: false }, leaf)).toBe('prev');
  });

  it('Right expands a closed row, enters an open one, and does nothing on a leaf', () => {
    expect(treeKeyAction({ key: 'ArrowRight', shiftKey: false }, closed)).toBe('expand');
    expect(treeKeyAction({ key: 'ArrowRight', shiftKey: false }, open)).toBe('first-child');
    expect(treeKeyAction({ key: 'ArrowRight', shiftKey: false }, leaf)).toBeNull();
  });

  it('Left collapses an open row, otherwise goes to the parent', () => {
    expect(treeKeyAction({ key: 'ArrowLeft', shiftKey: false }, open)).toBe('collapse');
    expect(treeKeyAction({ key: 'ArrowLeft', shiftKey: false }, closed)).toBe('parent');
    expect(treeKeyAction({ key: 'ArrowLeft', shiftKey: false }, leaf)).toBe('parent');
  });

  it('F2 renames, Delete trashes, Shift+F10 and the ContextMenu key open the menu', () => {
    expect(treeKeyAction({ key: 'F2', shiftKey: false }, leaf)).toBe('rename');
    expect(treeKeyAction({ key: 'Delete', shiftKey: false }, leaf)).toBe('trash');
    expect(treeKeyAction({ key: 'F10', shiftKey: true }, leaf)).toBe('menu');
    expect(treeKeyAction({ key: 'ContextMenu', shiftKey: false }, leaf)).toBe('menu');
    expect(treeKeyAction({ key: 'F10', shiftKey: false }, leaf)).toBeNull();
  });

  it('offers no Rename or Trash in the trash view, where those actions do not exist', () => {
    const trash = { ...leaf, isTrashView: true };
    expect(treeKeyAction({ key: 'F2', shiftKey: false }, trash)).toBeNull();
    expect(treeKeyAction({ key: 'Delete', shiftKey: false }, trash)).toBeNull();
    expect(treeKeyAction({ key: 'ContextMenu', shiftKey: false }, trash)).toBe('menu');
  });
});

describe('treeKeyTarget', () => {
  // Visible rows, top to bottom, by depth: a(0) > b(1) > c(2), d(1), e(0)
  const depths = [0, 1, 2, 1, 0];

  it('next and prev step one visible row, stopping at the ends', () => {
    expect(treeKeyTarget(depths, 1, 'next')).toBe(2);
    expect(treeKeyTarget(depths, 1, 'prev')).toBe(0);
    expect(treeKeyTarget(depths, 4, 'next')).toBeNull();
    expect(treeKeyTarget(depths, 0, 'prev')).toBeNull();
  });

  it('first-child is the row below when it is one level deeper', () => {
    expect(treeKeyTarget(depths, 1, 'first-child')).toBe(2);
    expect(treeKeyTarget(depths, 3, 'first-child')).toBeNull();
  });

  it('parent is the nearest row above that is shallower', () => {
    expect(treeKeyTarget(depths, 2, 'parent')).toBe(1);
    expect(treeKeyTarget(depths, 3, 'parent')).toBe(0);
    expect(treeKeyTarget(depths, 0, 'parent')).toBeNull();
  });
});
