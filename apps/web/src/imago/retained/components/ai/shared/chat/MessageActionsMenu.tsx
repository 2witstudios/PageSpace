'use client';

import React, { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { toast } from 'sonner';
import { Copy, Pencil, RotateCw, Trash2, Undo2 } from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/imago/retained/components/ui/context-menu';
import { cn } from '@/imago/retained/lib/utils';
import { SpokenTurnGlyph } from './SpokenTurnGlyph';
import { copyTextFor, messageMenuItems, messageTimeLabel } from './message-actions';
import { menuTargetClass } from './message-bubble-class';
import { copyText } from './copy-text';

export interface MessageActionsMenuProps {
  /** The message's whole text: what Copy takes when nothing inside it is selected. */
  text: string;
  createdAt?: Date;
  editedAt?: Date | null;
  spoken?: boolean;
  onEdit?: () => void;
  onDelete?: () => void;
  onRetry?: () => void;
  /** A retry is already in flight: a second one would regenerate (and bill) a second time. */
  retryDisabled?: boolean;
  onUndoFromHere?: () => void;
  /** No menu at all: the message is being edited, and the editor's own Save and Cancel are its actions. */
  plain?: boolean;
  className?: string;
  children: React.ReactNode;
}

type Selected = { readonly selected: string; readonly inside: boolean };

/** The viewer's selection, and whether it lies wholly inside `element`. */
const selectionIn = (element: HTMLElement | null): Selected => {
  const selection = typeof window === 'undefined' ? null : window.getSelection();
  if (!element || !selection || selection.isCollapsed) return { selected: '', inside: false };
  const inside = element.contains(selection.anchorNode) && element.contains(selection.focusNode);
  return { selected: selection.toString(), inside };
};

/**
 * What keeps the browser's own menu inside a message: a link ("Open link in new tab", "Copy link")
 * and an image ("Save image as…"), with any pointer. A code block is ours: a reply that is only
 * code must still reach Retry and Delete, and its own copy button and our Copy cover copying.
 */
export const nativeMenuTarget = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('a, img') !== null;

/**
 * One message's menu, a right-click away (a long-press on touch, Shift+F10 or the Menu key from
 * the keyboard). There are no visible buttons. Every message has it, with its time and Copy; the
 * rest are whatever the viewer may do. A right-click on a link, an image or code stays the
 * browser's.
 */
export function MessageActionsMenu({
  text,
  createdAt,
  editedAt,
  spoken = false,
  onEdit,
  onDelete,
  onRetry,
  retryDisabled = false,
  onUndoFromHere,
  plain = false,
  className,
  children,
}: MessageActionsMenuProps) {
  const target = useRef<HTMLDivElement>(null);
  // The selection as it stood when the right button went down. On a Mac the right-click itself
  // selects the word under the pointer before `contextmenu` fires, and that is not something the
  // viewer chose to copy. It belongs to that one right-click: the contextmenu right after it takes
  // it (and drops it if the browser's menu gets the event), and any other pointerdown or key
  // clears it, so a later open (Shift+F10) reads the selection as it is then.
  const beforeRightClick = useRef<Selected | null>(null);
  const forThisOpen = useRef<Selected | null>(null);
  // Delete and Undo open a dialog. Opening it while this modal menu is still closing left
  // `pointer-events: none` on the body (the dialog kept the menu's value and put it back), so the
  // dialog waits until the menu has closed and handed focus back.
  const afterClose = useRef<(() => void) | null>(null);
  // Fixed when the menu opens: choosing Copy moves focus into the menu first.
  const copyChoice = useRef(text);
  // Set from the pointerdown (or keydown) that precedes every contextmenu: while it is set the
  // trigger is disabled, so the event goes to the browser untouched. Nothing stops propagation, so
  // outside-click handlers (an open popover's) still see the pointerdown. Committed synchronously
  // (flushSync, in the capture phase): the trigger's own bubble-phase handler for this same
  // pointerdown is where a touch long-press starts, and it must already be the disabled one.
  const [nativeMenu, setNativeMenu] = useState(false);
  const markNativeMenu = (native: boolean) => {
    if (native !== nativeMenu) flushSync(() => setNativeMenu(native));
  };

  if (plain) return <div className={className}>{children}</div>;

  const items = messageMenuItems({
    canEdit: onEdit !== undefined,
    canRetry: onRetry !== undefined,
    canUndo: onUndoFromHere !== undefined,
    canDelete: onDelete !== undefined,
  });

  const openFromKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: box.left + Math.min(box.width / 2, 24),
      clientY: box.top + Math.min(box.height / 2, 16),
    }));
  };

  const copy = (event: Event) => {
    const menu = event.currentTarget instanceof HTMLElement ? event.currentTarget.parentElement : null;
    void copyText(copyChoice.current, menu).then((copied) => {
      if (!copied) toast.error("Couldn't copy");
    });
  };

  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) copyChoice.current = copyTextFor({ ...(forThisOpen.current ?? selectionIn(target.current)), whole: text });
        forThisOpen.current = null;
      }}
    >
      <ContextMenuTrigger asChild disabled={nativeMenu}>
        <div
          ref={target}
          tabIndex={-1}
          data-message-menu=""
          onKeyDown={openFromKeyboard}
          onPointerDownCapture={(event) => {
            markNativeMenu(nativeMenuTarget(event.target));
            beforeRightClick.current = event.button === 2 ? selectionIn(target.current) : null;
          }}
          onMouseDownCapture={(event) => {
            // pointerdown already took the snapshot; the browser changes the selection after both.
            if (event.button === 2 && beforeRightClick.current === null) beforeRightClick.current = selectionIn(target.current);
          }}
          onContextMenuCapture={() => {
            // Only the contextmenu right after the right button went down may use its snapshot,
            // and not at all when the event is the browser's (the trigger is disabled).
            forThisOpen.current = nativeMenu ? null : beforeRightClick.current;
            beforeRightClick.current = null;
          }}
          onKeyDownCapture={(event) => {
            beforeRightClick.current = null;
            // The Menu key on a focused link inside the message: the link's menu is the browser's.
            markNativeMenu(event.target !== event.currentTarget && nativeMenuTarget(event.target));
          }}
          className={cn(className, menuTargetClass)}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-52"
        onCloseAutoFocus={(event) => {
          const run = afterClose.current;
          afterClose.current = null;
          if (!run) return;
          // The dialog takes focus; handing it back to the message first would only flash a ring.
          event.preventDefault();
          run();
        }}
      >
        {createdAt && (
          <ContextMenuLabel data-testid="message-time" className="flex items-center gap-1 text-xs font-normal text-muted-foreground">
            {messageTimeLabel(createdAt, Boolean(editedAt))}
            {spoken && <SpokenTurnGlyph className="ml-1" />}
          </ContextMenuLabel>
        )}
        {items.map((item) => {
          switch (item) {
            case 'copy':
              return <ContextMenuItem key={item} data-testid="message-copy" onSelect={copy}><Copy />Copy</ContextMenuItem>;
            case 'edit':
              return <ContextMenuItem key={item} data-testid="message-edit" onSelect={onEdit}><Pencil />Edit</ContextMenuItem>;
            case 'retry':
              return <ContextMenuItem key={item} data-testid="message-retry" disabled={retryDisabled} onSelect={onRetry}><RotateCw />Retry</ContextMenuItem>;
            case 'undo':
              return <ContextMenuItem key={item} data-testid="message-undo" onSelect={() => { afterClose.current = onUndoFromHere ?? null; }}><Undo2 />Undo changes from here</ContextMenuItem>;
            case 'delete':
              return (
                <React.Fragment key={item}>
                  <ContextMenuSeparator />
                  <ContextMenuItem data-testid="message-delete" variant="destructive" onSelect={() => { afterClose.current = onDelete ?? null; }}><Trash2 />Delete</ContextMenuItem>
                </React.Fragment>
              );
          }
        })}
      </ContextMenuContent>
    </ContextMenu>
  );
}
