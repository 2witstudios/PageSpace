// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageActionsMenu } from '../MessageActionsMenu';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

/** Whether the menu is still in the document when a handler runs. */
const menuOpenWhen = () => {
  const seen: boolean[] = [];
  const handler = vi.fn(() => {
    seen.push(document.querySelector('[data-slot="context-menu-content"]') !== null);
  });
  return { handler, seen };
};

describe('MessageActionsMenu — a dialog waits for the menu to close', () => {
  // A dialog opened while this modal menu is still closing kept the menu's `pointer-events: none`
  // on the body and put it back when it closed, so nothing on the page took a click. In a browser
  // the menu stays mounted through its exit animation; the handler must run only once it is gone.
  it.each([
    ['Delete', 'message-delete', 'onDelete'],
    ['Undo changes from here', 'message-undo', 'onUndoFromHere'],
  ] as const)('%s runs only after the menu has left the document', async (_label, testId, prop) => {
    const { handler, seen } = menuOpenWhen();
    const props = { onDelete: vi.fn(), onUndoFromHere: vi.fn(), [prop]: handler };
    const { container } = render(<MessageActionsMenu text="Hi" {...props}><p>Hi</p></MessageActionsMenu>);
    fireEvent.contextMenu(container.querySelector('[data-message-menu]')!);
    await userEvent.click(await screen.findByTestId(testId));

    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(seen).toEqual([false]);
  });

  it('Edit and Retry act at once: they open no dialog', async () => {
    const { handler, seen } = menuOpenWhen();
    const { container } = render(<MessageActionsMenu text="Hi" onEdit={handler}><p>Hi</p></MessageActionsMenu>);
    fireEvent.contextMenu(container.querySelector('[data-message-menu]')!);
    await userEvent.click(await screen.findByTestId('message-edit'));

    expect(seen).toEqual([true]);
  });
});
