// @vitest-environment jsdom
import Link from '@/imago/routing/link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '../../test-support/pointer-event';
import { createPortal } from 'react-dom';
import { ObjectMenu } from './object-menu';
import { ObjectMenuRow } from './object-menu-row';
import type { ObjectMenuGroups } from './object-menu-model';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const groupsOf = (onRename = vi.fn(), onTrash = vi.fn()): ObjectMenuGroups => [
  [
    { kind: 'link', key: 'open', label: 'Open', href: '/d1/files/plan' },
    { kind: 'link', key: 'open-new-tab', label: 'Open in new tab', href: '/d1/files/plan', newTab: true },
    { kind: 'action', key: 'rename', label: 'Rename', onSelect: onRename },
  ],
  [],
  [{ kind: 'action', key: 'trash', label: 'Trash', icon: 'trash', danger: true, onSelect: onTrash }],
];

const renderRow = (groups: ObjectMenuGroups = groupsOf()) =>
  render(
    <ObjectMenuRow as="li" className="flex">
      <Link href="/d1/files/plan">Plan</Link>
      <ObjectMenu label="Actions for Plan" groups={groups} />
    </ObjectMenuRow>,
  );

const menu = () => screen.queryByRole('menu', { name: 'Actions for Plan' });
const link = () => screen.getByRole('link', { name: 'Plan' });

describe('ObjectMenu', () => {
  it('opens from its ⋯ with the groups, separated, the empty group dropped', () => {
    renderRow();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Plan' }), { key: 'Enter' });
    const open = menu();
    expect(open).not.toBeNull();
    expect(within(open as HTMLElement).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Open',
      'Open in new tab',
      'Rename',
      'Trash',
    ]);
    expect(within(open as HTMLElement).getAllByRole('separator')).toHaveLength(1);
  });

  it('opens on a right-click anywhere on the row, without the browser menu', () => {
    renderRow();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      link().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it('opens on Shift+F10 and on the ContextMenu key from the focused row', () => {
    renderRow();
    fireEvent.keyDown(link(), { key: 'F10', shiftKey: true });
    expect(menu()).not.toBeNull();
    cleanup();
    renderRow();
    fireEvent.keyDown(link(), { key: 'ContextMenu' });
    expect(menu()).not.toBeNull();
  });

  it('ignores plain F10', () => {
    renderRow();
    fireEvent.keyDown(link(), { key: 'F10' });
    expect(menu()).toBeNull();
  });

  it('opens on a touch long-press and swallows the click that follows', () => {
    vi.useFakeTimers();
    renderRow();
    const row = link();
    fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 5, clientY: 5 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(menu()).not.toBeNull();
    fireEvent.pointerUp(row, { pointerType: 'touch' });
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    row.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
  });

  it('does not long-press a touch that scrolls, a short tap or a mouse press', () => {
    vi.useFakeTimers();
    renderRow();
    fireEvent.pointerDown(link(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    fireEvent.pointerMove(link(), { pointerType: 'touch', clientX: 5, clientY: 40 });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.pointerDown(link(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    fireEvent.pointerUp(link(), { pointerType: 'touch' });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.pointerDown(link(), { pointerType: 'mouse', clientX: 5, clientY: 5 });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(menu()).toBeNull();
  });

  it('runs an action once the menu has closed, and marks a danger item', async () => {
    const onTrash = vi.fn();
    renderRow(groupsOf(vi.fn(), onTrash));
    fireEvent.keyDown(link(), { key: 'ContextMenu' });
    const trash = screen.getByRole('menuitem', { name: 'Trash' });
    expect(trash.className).toContain('text-status-danger');
    fireEvent.click(trash);
    expect(menu()).toBeNull();
    await waitFor(() => expect(onTrash).toHaveBeenCalledTimes(1));
  });

  it('moves through its items with the arrow keys', async () => {
    renderRow();
    fireEvent.keyDown(link(), { key: 'ContextMenu' });
    const items = within(menu() as HTMLElement).getAllByRole('menuitem');
    fireEvent.keyDown(menu() as HTMLElement, { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(items[0] as HTMLElement, { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement).toBe(items[1]));
  });

  it('draws a new-tab link that opens in a new tab', () => {
    renderRow();
    fireEvent.keyDown(link(), { key: 'ContextMenu' });
    const newTab = screen.getByRole('menuitem', { name: 'Open in new tab' });
    expect(newTab.getAttribute('target')).toBe('_blank');
    expect(newTab.getAttribute('href')).toBe('/d1/files/plan');
  });

  it('works without a row, from its own ⋯', () => {
    render(<ObjectMenu label="Actions for Plan" groups={groupsOf()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Plan' }), { key: 'Enter' });
    expect(menu()).not.toBeNull();
  });

  it('ignores gestures that start in a dialog the row portals out (review: major)', () => {
    vi.useFakeTimers();
    render(
      <ObjectMenuRow as="li">
        <Link href="/d1/files/plan">Plan</Link>
        <ObjectMenu label="Actions for Plan" groups={groupsOf()} />
        {createPortal(<input aria-label="Name" />, document.body)}
      </ObjectMenuRow>,
    );
    const field = screen.getByRole('textbox', { name: 'Name' });
    const right = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      field.dispatchEvent(right);
    });
    expect(right.defaultPrevented).toBe(false);
    fireEvent.pointerDown(field, { pointerType: 'touch', clientX: 5, clientY: 5 });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(menu()).toBeNull();
  });

  it('ignores Shift+F10 from a dialog the row portals out', () => {
    render(
      <ObjectMenuRow as="li">
        <Link href="/d1/files/plan">Plan</Link>
        <ObjectMenu label="Actions for Plan" groups={groupsOf()} />
        {createPortal(<button type="button">Save</button>, document.body)}
      </ObjectMenuRow>,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), { key: 'F10', shiftKey: true });
    expect(menu()).toBeNull();
  });

  it('lets a keyboard click through after a long-press, and forgets the press once released (review: minor)', () => {
    vi.useFakeTimers();
    renderRow();
    const row = link();
    fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 5, clientY: 5 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.pointerUp(row, { pointerType: 'touch' });
    const keyboardClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    row.dispatchEvent(keyboardClick);
    expect(keyboardClick.defaultPrevented).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const laterTap = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    row.dispatchEvent(laterTap);
    expect(laterTap.defaultPrevented).toBe(false);
  });
});
