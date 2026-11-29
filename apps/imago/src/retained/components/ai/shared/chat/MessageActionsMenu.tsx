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
} from '@/retained/components/ui/context-menu';
import { cn } from '@/retained/lib/utils';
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
 * What keeps the browser's own menu inside a message: a link ("Open link in new tab", "Copy link"),
 * an image ("Save image as…"), and with a mouse a code block, whose text is often copied in part.
 * On touch a code block is ours: a long-press there would otherwise do nothing at all (the message
 * suppresses selection and the callout), and our menu has Copy.
 */
export const nativeMenuTarget = (target: EventTarget | null, pointerType: string): boolean => {
  if (!(target instanceof Element)) return false;
  const touch = pointerType === 'touch' || pointerType === 'pen';
  return target.closest(touch ? 'a, img' : 'a, img, pre') !== null;
};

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
  // viewer chose to copy.
  const beforeRightClick = useRef<Selected | null>(null);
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
        if (open) copyChoice.current = copyTextFor({ ...(beforeRightClick.current ?? selectionIn(target.current)), whole: text });
        beforeRightClick.current = null;
      }}
    >
      <ContextMenuTrigger asChild disabled={nativeMenu}>
        <div
          ref={target}
          tabIndex={-1}
          data-message-menu=""
          onKeyDown={openFromKeyboard}
          onPointerDownCapture={(event) => {
            markNativeMenu(nativeMenuTarget(event.target, event.pointerType));
            if (event.button === 2) beforeRightClick.current = selectionIn(target.current);
          }}
          onMouseDownCapture={(event) => {
            if (event.button === 2) beforeRightClick.current = selectionIn(target.current);
          }}
          // The Menu key on a focused link inside the message: the link's menu is the browser's.
          onKeyDownCapture={(event) => markNativeMenu(event.target !== event.currentTarget && nativeMenuTarget(event.target, 'mouse'))}
          className={cn(className, menuTargetClass)}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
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
              return <ContextMenuItem key={item} data-testid="message-undo" onSelect={onUndoFromHere}><Undo2 />Undo changes from here</ContextMenuItem>;
            case 'delete':
              return (
                <React.Fragment key={item}>
                  <ContextMenuSeparator />
                  <ContextMenuItem data-testid="message-delete" variant="destructive" onSelect={onDelete}><Trash2 />Delete</ContextMenuItem>
                </React.Fragment>
              );
          }
        })}
      </ContextMenuContent>
    </ContextMenu>
  );
}
