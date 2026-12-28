// @vitest-environment jsdom
import '@/test/imago-setup';
import { useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSidebarHotkey } from '@/imago/ui/frame/hotkeys/use-sidebar-hotkey';
import { ChatTextarea, type ChatTextareaRef } from '../ChatTextarea';

const setup = (initial: string, formattingShortcuts = true) => {
  const seen = { value: initial, toggles: 0 };
  function Composer() {
    const [value, setValue] = useState(initial);
    const ref = useRef<ChatTextareaRef>(null);
    seen.value = value;
    useSidebarHotkey(() => (seen.toggles += 1));
    return (
      <>
        <ChatTextarea ref={ref} value={value} onChange={setValue} onSend={() => {}} formattingShortcuts={formattingShortcuts} />
        <button onClick={() => ref.current?.format('bold')}>Bold</button>
      </>
    );
  }
  render(<Composer />);
  const field = screen.getByTestId<HTMLTextAreaElement>('chat-textarea');
  const select = (start: number, end: number) =>
    act(() => {
      field.focus();
      field.setSelectionRange(start, end);
    });
  const selected = () => field.value.slice(field.selectionStart, field.selectionEnd);
  return { seen, field, select, selected };
};

// jsdom is not an Apple platform, so Meta resolves to Ctrl.
const ctrlB = { key: 'b', code: 'KeyB', ctrlKey: true };

describe('ChatTextarea formatting', () => {
  it('bolds the highlighted text from a button, and keeps it highlighted', () => {
    const { seen, field, select, selected } = setup('say hello there');
    select(4, 9);
    fireEvent.click(screen.getByText('Bold'));
    expect(seen.value).toBe('say **hello** there');
    expect(selected()).toBe('hello');
    expect(field).toHaveFocus();
  });

  it('bolds and unbolds with the shortcut, leaving the sidebar alone', () => {
    const { seen, field, select } = setup('say hello there');
    select(4, 9);
    fireEvent.keyDown(field, ctrlB);
    expect(seen.value).toBe('say **hello** there');
    fireEvent.keyDown(field, ctrlB);
    expect(seen).toEqual({ value: 'say hello there', toggles: 0 });
  });

  it('keeps a mention inside the selection, even when only part of it is highlighted', () => {
    const { seen, field, select } = setup('ask @[Alice](u1:user) now');
    select(0, 7);
    fireEvent.keyDown(field, ctrlB);
    expect(seen.value).toBe('**ask @[Alice](u1:user)** now');
    fireEvent.keyDown(field, ctrlB);
    expect(seen.value).toBe('ask @[Alice](u1:user) now');
  });

  it('leaves the shortcut to the sidebar where formatting is off', () => {
    const { seen, field, select } = setup('hello', false);
    select(0, 5);
    fireEvent.keyDown(field, ctrlB);
    expect(seen).toEqual({ value: 'hello', toggles: 1 });
  });
});
