'use client';

import React, { useRef } from 'react';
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
 * an image ("Save image as…") and a code block, whose text is often copied in part.
 */
const NATIVE_MENU_TARGETS = 'a, img, pre';
const wantsNativeMenu = (event: React.SyntheticEvent): boolean =>
  event.target instanceof Element && event.target.closest(NATIVE_MENU_TARGETS) !== null;

/**
 * One message's actions, a right-click away (a long-press on touch, Shift+F10 or the Menu key
 * from the keyboard). There are no visible buttons. A message with no actions renders as a plain
 * block, so the browser's own menu stays; so does a right-click on a link, an image or code.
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
  const items = messageMenuItems({
    canEdit: onEdit !== undefined,
    canRetry: onRetry !== undefined,
    canUndo: onUndoFromHere !== undefined,
    canDelete: onDelete !== undefined,
  });

  if (items.length === 0) return <div className={className}>{children}</div>;

  const noteSelection = (event: React.PointerEvent | React.MouseEvent) => {
    if (event.button === 2) beforeRightClick.current = selectionIn(target.current);
  };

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
      <ContextMenuTrigger asChild>
        <div
          ref={target}
          tabIndex={0}
          data-message-menu=""
          onKeyDown={openFromKeyboard}
          onPointerDownCapture={(event) => {
            noteSelection(event);
            // A long-press on a link or image is the browser's, as a right-click on one is.
            if (wantsNativeMenu(event)) event.stopPropagation();
          }}
          onMouseDownCapture={noteSelection}
          onContextMenuCapture={(event) => {
            // Stopped before Radix's own handler, and not default-prevented: the browser's menu opens.
            if (wantsNativeMenu(event)) {
              beforeRightClick.current = null;
              event.stopPropagation();
            }
          }}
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
