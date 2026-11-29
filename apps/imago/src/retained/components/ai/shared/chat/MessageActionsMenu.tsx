'use client';

import React, { useRef } from 'react';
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

export interface MessageActionsMenuProps {
  role: 'user' | 'assistant' | 'system';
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

/** The viewer's selection, when it lies wholly inside `element`. */
const selectionInside = (element: HTMLElement | null): { selected: string; inside: boolean } => {
  const selection = typeof window === 'undefined' ? null : window.getSelection();
  if (!element || !selection || selection.isCollapsed) return { selected: '', inside: false };
  const inside = element.contains(selection.anchorNode) && element.contains(selection.focusNode);
  return { selected: selection.toString(), inside };
};

/**
 * One message's actions, a right-click away (a long-press on touch, Shift+F10 or the Menu key
 * from the keyboard). There are no visible buttons. A message with no actions renders as a plain
 * block, so the browser's own menu stays.
 */
export function MessageActionsMenu({
  role,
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
  // Read when the menu opens: choosing Copy moves focus into the menu first.
  const copyText = useRef(text);
  const items = messageMenuItems({
    role,
    canEdit: onEdit !== undefined,
    canRetry: onRetry !== undefined,
    canUndo: onUndoFromHere !== undefined,
    canDelete: onDelete !== undefined,
  });

  if (items.length === 0) return <div className={className}>{children}</div>;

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

  const copy = () => {
    void navigator.clipboard?.writeText(copyText.current).catch(() => undefined);
  };

  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) copyText.current = copyTextFor({ ...selectionInside(target.current), whole: text });
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          ref={target}
          tabIndex={0}
          data-message-menu=""
          onKeyDown={openFromKeyboard}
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
