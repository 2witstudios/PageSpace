// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Popover, PopoverContent, PopoverTrigger } from '@/imago/retained/components/ui/popover';
import { Dialog, DialogContent, DialogTitle } from '@/imago/retained/components/ui/dialog';
import { useState } from 'react';
import { MessageRenderer } from '../MessageRenderer';
import { CompactMessageRenderer } from '../CompactMessageRenderer';
import type { ConversationMessage } from '../message-types';
import { forgetComposedHere, noteComposedHere } from '@/imago/retained/stores/conversationMessages/composedHere';

beforeEach(() => {
  auth.user = { id: 'user-1', name: 'Test User' };
  forgetComposedHere();
  toastError.mockClear();
});

const auth = vi.hoisted(() => ({ user: { id: 'user-1', name: 'Test User' } as { id: string; name: string } | null }));
vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: auth.user }),
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));

vi.mock('@/imago/retained/hooks/useSocket', () => ({
  useSocket: () => null,
}));

const message = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'msg-1',
  role: 'user',
  userId: 'user-1',
  parts: [{ type: 'text', text: 'Thanks' }],
  createdAt: new Date(2026, 10, 29, 15, 7, 42),
  ...overrides,
});

const handlers = () => ({
  onEdit: vi.fn(async () => undefined),
  onDelete: vi.fn(async () => undefined),
  onRetry: vi.fn(),
  onUndoFromHere: vi.fn(),
});

const renderers = [
  ['MessageRenderer', MessageRenderer],
  ['CompactMessageRenderer', CompactMessageRenderer],
] as const;

const bubbleOf = (container: HTMLElement) => container.querySelector('[data-testid="chat-message"] .rounded-2xl');
const menuItems = () => screen.getAllByRole('menuitem').map((item) => item.textContent);

describe.each(renderers)('%s — a user message', (_name, Renderer) => {
  it('is the viewer’s compact bubble: right-aligned, as wide as its words, no name row', () => {
    const { container } = render(<Renderer message={message()} />);
    const bubble = bubbleOf(container);

    expect(bubble?.className.split(' ')).toEqual(
      expect.arrayContaining(['ml-auto', 'w-fit', 'max-w-[85%]', 'px-3', 'py-2', 'rounded-2xl', 'bg-primary-soft', 'text-chat']),
    );
    expect(screen.queryByTestId('message-sender')).not.toBeInTheDocument();
    expect(screen.queryByText('Test User')).not.toBeInTheDocument();
  });

  it('reads at text-chat with the snug bubble prose, its first and last block the ones its edge rules reach', () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'One\n\nTwo\n\n- three' }] })} />);
    const prose = bubbleOf(container)?.querySelector('.chat-bubble-prose');

    expect(prose?.classList.contains('prose-chat')).toBe(true);
    // .chat-bubble-prose zeroes the first block's top margin and the last block's bottom one with
    // :first-child / :last-child; Streamdown must keep the blocks as siblings for that to land.
    const blocks = [...(prose?.querySelectorAll('p, ul') ?? [])];
    expect(blocks.map((block) => block.tagName)).toEqual(['P', 'P', 'UL']);
    expect(blocks[0]?.matches(':first-child')).toBe(true);
    expect(blocks[2]?.matches(':last-child')).toBe(true);
    expect(blocks[1]?.parentElement).toBe(blocks[0]?.parentElement);
  });

  it('is the viewer’s when this tab sent it, before the server names its author', () => {
    noteComposedHere('msg-1');
    const { container } = render(<Renderer message={message({ userId: undefined })} />);

    expect(bubbleOf(container)?.classList.contains('bg-primary-soft')).toBe(true);
    expect(screen.queryByTestId('message-sender')).not.toBeInTheDocument();
  });

  it('is not the viewer’s when a confirmed message arrives with no author and this tab did not send it', () => {
    const { container } = render(<Renderer message={message({ userId: undefined })} />);

    expect(bubbleOf(container)?.classList.contains('bg-primary-soft')).toBe(false);
    expect(screen.getByTestId('message-sender')).toBeInTheDocument();
  });

  it('while auth loads, is never shown as someone else’s', () => {
    auth.user = null;
    const { container } = render(<Renderer message={message({ userId: 'user-1', userName: 'Test User' })} />);

    expect(bubbleOf(container)?.classList.contains('bg-primary-soft')).toBe(true);
    expect(screen.queryByTestId('message-sender')).not.toBeInTheDocument();
  });

  it('from someone else, has their muted name over a neutral bubble', () => {
    const { container } = render(<Renderer message={message({ userId: 'user-2', userName: 'Ada Lovelace', userAccountType: 'human' })} />);
    const bubble = bubbleOf(container);

    expect(screen.getByTestId('message-sender')).toHaveTextContent('Ada Lovelace');
    expect(screen.getByTestId('message-sender').className).toContain('text-2xs');
    expect(bubble?.classList.contains('bg-primary-soft')).toBe(false);
    expect(bubble?.className.split(' ')).toEqual(expect.arrayContaining(['bg-surface-sunken', 'border', 'border-hairline']));
    expect(screen.queryByLabelText('AI agent account')).not.toBeInTheDocument();
  });

  it('from an agent writing as a user, badges the agent beside its name', () => {
    render(<Renderer message={message({ userId: 'agent-1', userName: 'PageSpace Support', userAccountType: 'agent' })} />);

    expect(screen.getByTestId('message-sender')).toHaveTextContent('PageSpace Support');
    expect(screen.getByLabelText('AI agent account')).toBeInTheDocument();
  });

  it('shows no time, footer or buttons: its actions are in its menu', () => {
    const { container } = render(<Renderer message={message()} {...handlers()} isLastUserMessage />);

    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.textContent).toBe('Thanks');
  });
});

describe.each(renderers)('%s — the message menu', (_name, Renderer) => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  const target = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-message-menu]');

  it('opens on right-click with the time, then Copy, Edit, Retry and Delete', async () => {
    const { container } = render(<Renderer message={message({ editedAt: new Date() })} {...handlers()} isLastUserMessage />);
    fireEvent.contextMenu(target(container)!);

    const time = new Date(2026, 10, 29, 15, 7, 42).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(await screen.findByTestId('message-time')).toHaveTextContent(`${time} · edited`);
    expect(menuItems()).toEqual(['Copy', 'Edit', 'Retry', 'Delete']);
    expect(screen.getByTestId('message-retry')).toBeInTheDocument();
    expect(screen.getByTestId('message-delete').getAttribute('data-variant')).toBe('destructive');
    expect(screen.getByRole('separator')).toBeInTheDocument();
  });

  it('marks a spoken turn in its time label', async () => {
    const { container } = render(<Renderer message={message({ source: 'voice' })} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);

    expect(await screen.findByTestId('message-time')).toContainElement(screen.getByTestId('spoken-turn-glyph'));
  });

  it('offers a reply Edit too, as the old buttons did, and edits it in place', async () => {
    const { container } = render(<Renderer message={message({ role: 'assistant', parts: [{ type: 'text', text: 'Hello' }] })} {...handlers()} isLastAssistantMessage />);
    fireEvent.contextMenu(target(container)!);

    await screen.findByTestId('message-copy');
    expect(menuItems()).toEqual(['Copy', 'Edit', 'Retry', 'Delete']);
    await userEvent.click(screen.getByTestId('message-edit'));
    expect(await screen.findByRole('textbox')).toHaveValue('Hello');
  });

  it('offers a reply that changed things Undo changes from here, before Delete', async () => {
    const reply = message({
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Renamed it.' },
        { type: 'tool-rename_page', toolCallId: 't1', state: 'output-available', input: { title: 'Plan' }, output: { success: true } },
      ] as ConversationMessage['parts'],
    });
    const actions = handlers();
    const { container } = render(<Renderer message={reply} {...actions} isLastAssistantMessage />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-undo'));

    expect(actions.onUndoFromHere).toHaveBeenCalledWith('msg-1');
  });

  it('keeps Retry disabled while a retry is in flight', async () => {
    const actions = handlers();
    const { container } = render(<Renderer message={message()} {...actions} isLastUserMessage retryDisabled />);
    fireEvent.contextMenu(target(container)!);

    expect(await screen.findByTestId('message-retry')).toHaveAttribute('data-disabled');
  });

  it('copies the whole message when nothing in it is selected', async () => {
    const { container } = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-copy'));

    expect(writeText).toHaveBeenCalledWith('Thanks');
  });

  it('copies just the selection made inside the message', async () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'The quick brown fox' }] })} {...handlers()} />);
    const words = target(container)!.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(words, 4);
    range.setEnd(words, 9);
    window.getSelection()!.addRange(range);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-copy'));

    expect(writeText).toHaveBeenCalledWith('quick');
  });

  it('ignores the word a right-click selects on its own (macOS), and copies the whole message', async () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'The quick brown fox' }] })} {...handlers()} />);
    const menuTarget = target(container)!;
    // Nothing selected when the right button goes down; the browser then selects the word under it.
    fireEvent.pointerDown(menuTarget, { button: 2 });
    fireEvent.mouseDown(menuTarget, { button: 2 });
    const words = menuTarget.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(words, 4);
    range.setEnd(words, 9);
    window.getSelection()!.addRange(range);
    fireEvent.contextMenu(menuTarget);
    await userEvent.click(await screen.findByTestId('message-copy'));

    expect(writeText).toHaveBeenCalledWith('The quick brown fox');
  });

  it('copies through the older route when the Clipboard API is missing (plain-HTTP on-prem)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    let copied = '';
    const execCommand = vi.fn(() => {
      copied = (document.activeElement as HTMLTextAreaElement | null)?.value ?? '';
      return true;
    });
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    const { container } = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-copy'));

    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
    expect(copied).toBe('Thanks');
    expect(toastError).not.toHaveBeenCalled();
    expect(document.querySelector('textarea[aria-hidden="true"]')).toBeNull();
  });

  it('says it could not copy when both routes fail', async () => {
    writeText.mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true });
    const { container } = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-copy'));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn't copy"));
  });

  /** A right-click as a browser sends it: the pointerdown first, then the contextmenu. Says whether ours took it. */
  const rightClick = (element: Element, pointerType = 'mouse'): boolean => {
    // jsdom has no PointerEvent, so fireEvent would drop pointerType: set it on the event itself.
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 });
    Object.defineProperty(down, 'pointerType', { value: pointerType });
    act(() => {
      element.dispatchEvent(down);
    });
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('leaves the browser’s menu on a link, so Open link in new tab and Copy link still work', async () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'See https://example.com/docs now' }] })} {...handlers()} />);
    const link = target(container)!.querySelector('a')!;

    expect(rightClick(link)).toBe(false);
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    // The words around the link still open ours.
    expect(rightClick(target(container)!.querySelector('p')!)).toBe(true);
    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
  });

  it('lets a pointerdown on a link reach the page, so an open popover still closes', async () => {
    const outside = vi.fn();
    document.addEventListener('pointerdown', outside);
    const { container } = render(
      <>
        <Popover defaultOpen>
          <PopoverTrigger>Options</PopoverTrigger>
          <PopoverContent>Popover body</PopoverContent>
        </Popover>
        <Renderer message={message({ parts: [{ type: 'text', text: 'See https://example.com/docs now' }] })} {...handlers()} />
      </>,
    );
    expect(await screen.findByText('Popover body')).toBeInTheDocument();
    // Radix registers its outside-pointerdown listener a tick after opening.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.pointerDown(target(container)!.querySelector('a')!, { button: 0, pointerType: 'mouse' });

    expect(outside).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('Popover body')).not.toBeInTheDocument());
    document.removeEventListener('pointerdown', outside);
  });

  it('opens ours on code, with a mouse and on a touch long-press: a reply that is only code still reaches Retry and Delete', async () => {
    const code = message({ role: 'assistant', parts: [{ type: 'text', text: '```\nnpm run build\n```' }] });
    const mouse = render(<Renderer message={code} {...handlers()} isLastAssistantMessage />);
    expect(rightClick(mouse.container.querySelector('pre')!)).toBe(true);
    expect(await screen.findByTestId('message-retry')).toBeInTheDocument();
    expect(screen.getByTestId('message-delete')).toBeInTheDocument();
    mouse.unmount();

    const touch = render(<Renderer message={code} {...handlers()} />);
    // Android sends the long-press to the page as a contextmenu after a touch pointerdown.
    expect(rightClick(touch.container.querySelector('pre')!, 'touch')).toBe(true);
    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
  });

  it('forgets a selection taken for a right-click the browser’s menu got (select, right-click a link, clear, Shift+F10, Copy)', async () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'The quick brown fox at https://example.com/fox' }] })} {...handlers()} />);
    const menuTarget = target(container)!;
    const words = menuTarget.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(words, 4);
    range.setEnd(words, 9);
    window.getSelection()!.addRange(range);

    expect(rightClick(menuTarget.querySelector('a')!)).toBe(false);
    window.getSelection()!.removeAllRanges();
    menuTarget.focus();
    fireEvent.keyDown(menuTarget, { key: 'F10', shiftKey: true });
    await userEvent.click(await screen.findByTestId('message-copy'));

    expect(writeText).toHaveBeenCalledWith('The quick brown fox at https://example.com/fox');
  });

  it('copies the whole message, every text part, when nothing is selected', async () => {
    const reply = message({
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Renaming it now.' },
        { type: 'tool-rename_page', toolCallId: 't1', state: 'output-available', input: { title: 'Plan' }, output: { success: true } },
        { type: 'text', text: 'Done: it is called Plan.' },
      ] as ConversationMessage['parts'],
    });
    const { container } = render(<Renderer message={reply} {...handlers()} />);
    // Right-click the second run of text: Copy still takes the whole reply.
    fireEvent.contextMenu(container.querySelectorAll<HTMLElement>('[data-message-menu]')[1]!);
    await userEvent.click(await screen.findByTestId('message-copy'));

    expect(writeText).toHaveBeenCalledWith('Renaming it now.\n\nDone: it is called Plan.');
  });

  it('opens Delete’s confirmation once the menu has closed, so cancelling leaves the page clickable', async () => {
    const composer = vi.fn();
    const { container } = render(<><Renderer message={message()} {...handlers()} /><button type="button" onClick={composer}>Composer</button></>);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-delete'));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    await userEvent.click(screen.getByRole('button', { name: 'Composer' }));
    expect(composer).toHaveBeenCalled();
  });

  it('opens Undo’s dialog once the menu has closed, so closing it leaves the page clickable', async () => {
    const composer = vi.fn();
    function WithUndoDialog() {
      const [open, setOpen] = useState(false);
      const reply = message({
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Renamed it.' },
          { type: 'tool-rename_page', toolCallId: 't1', state: 'output-available', input: { title: 'Plan' }, output: { success: true } },
        ] as ConversationMessage['parts'],
      });
      return (
        <>
          <Renderer message={reply} {...handlers()} onUndoFromHere={() => setOpen(true)} />
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent><DialogTitle>Undo changes</DialogTitle><button type="button" onClick={() => setOpen(false)}>Keep changes</button></DialogContent>
          </Dialog>
          <button type="button" onClick={composer}>Composer</button>
        </>
      );
    }
    const { container } = render(<WithUndoDialog />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-undo'));
    await userEvent.click(await screen.findByRole('button', { name: 'Keep changes' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    await userEvent.click(screen.getByRole('button', { name: 'Composer' }));
    expect(composer).toHaveBeenCalled();
  });

  it('keeps a touch long-press on a link the browser’s', () => {
    const { container } = render(<Renderer message={message({ parts: [{ type: 'text', text: 'See https://example.com/docs now' }] })} {...handlers()} />);

    expect(rightClick(target(container)!.querySelector('a')!, 'touch')).toBe(false);
  });

  it('edits from the menu, the bubble opening to its full width for the editor', async () => {
    const { container } = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-edit'));

    expect(await screen.findByRole('textbox')).toHaveValue('Thanks');
    expect(bubbleOf(container)?.classList.contains('w-full')).toBe(true);
    expect(bubbleOf(container)?.classList.contains('w-fit')).toBe(false);
  });

  it('asks before deleting, from the menu', async () => {
    const { container } = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.contextMenu(target(container)!);
    await userEvent.click(await screen.findByTestId('message-delete'));

    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  });

  it('is focusable and opens from the keyboard with Shift+F10 or the Menu key', async () => {
    const { container, unmount } = render(<Renderer message={message()} {...handlers()} />);
    const focusable = target(container)!;
    // Focusable, but not a tab stop of its own: its thread's list makes one message the tab stop.
    expect(focusable.tabIndex).toBe(-1);
    focusable.focus();
    expect(document.activeElement).toBe(focusable);
    expect(focusable.className).toContain('focus-visible:ring-2');
    fireEvent.keyDown(focusable, { key: 'F10', shiftKey: true });
    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
    unmount();

    const again = render(<Renderer message={message()} {...handlers()} />);
    fireEvent.keyDown(target(again.container)!, { key: 'ContextMenu' });
    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
  });

  it('keeps a long-press for the menu on touch: no iOS callout, no selection on coarse pointers', () => {
    const { container } = render(<Renderer message={message()} {...handlers()} />);

    expect(target(container)!.className.split(' ')).toEqual(
      expect.arrayContaining(['[-webkit-touch-callout:none]', 'pointer-coarse:select-none']),
    );
  });

  it('gives a read-only viewer the time and Copy, and nothing else', async () => {
    const { container } = render(<Renderer message={message({ editedAt: new Date() })} />);
    fireEvent.contextMenu(target(container)!);

    expect(await screen.findByTestId('message-time')).toHaveTextContent('· edited');
    expect(menuItems()).toEqual(['Copy']);
    await userEvent.click(screen.getByTestId('message-copy'));
    expect(writeText).toHaveBeenCalledWith('Thanks');
  });
});
