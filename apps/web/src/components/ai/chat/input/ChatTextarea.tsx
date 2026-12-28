'use client';

import React, { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { useSuggestion } from '@/hooks/useSuggestion';
import { MentionPickerPortal } from '@/components/mentions/MentionPickerPortal';
import {
  SuggestionProvider,
  useSuggestionContext,
} from '@/components/providers/SuggestionProvider';
import { cn } from '@/lib/utils';
import { MentionHighlightOverlay } from '@/components/ui/mention-highlight-overlay';
import { useMentionOverlay } from '@/hooks/useMentionOverlay';
import { useMessageTokens } from '@/hooks/useMessageTokens';
import { useEnterToSend } from '@/hooks/useEnterToSend';
import { useCommandSuggestion } from '@/hooks/useCommandSuggestion';
import { CommandPickerPortal } from '@/components/commands/CommandPickerPortal';
import { commandResultsAnnouncement } from '@/lib/commands/command-picker-core';
import {
  FORMAT_BINDINGS,
  formatMarkdown,
  mergeEdits,
  type MarkdownFormat,
  type TextEdit,
} from '@/lib/editor/markdown-format';
import { matchesKeyEvent, resolvePlatformBinding } from '@/stores/useHotkeyStore';

const FORMATS = Object.keys(FORMAT_BINDINGS) as MarkdownFormat[];

/** Replace a range as if typed: the browser can undo it, and React's onChange sees it. */
const typeEdit = (element: HTMLTextAreaElement, { start, end, insert }: TextEdit) => {
  element.setSelectionRange(start, end);
  if (
    typeof document.execCommand === 'function' &&
    document.execCommand(insert ? 'insertText' : 'delete', false, insert)
  ) {
    return;
  }
  element.setRangeText(insert, start, end, 'end');
  element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
};

// Typography classes applied to both the textarea and the mention overlay.
// They must stay in sync — mismatched line-height causes the overlay text to
// drift relative to the caret with each newline.
// text-chat is the chat's reading size at every width, so what you type matches what you read.
const CHAT_TYPOGRAPHY = 'text-chat leading-relaxed';

export interface ChatTextareaProps {
  /** Current input value (markdown format with @[label](id:type) mentions) */
  value: string;
  /** Input change handler (receives markdown format) */
  onChange: (value: string) => void;
  /** Send message handler (triggered on Enter without Shift) */
  onSend: () => void;
  /** Allow Enter to send when the textarea is empty, for attachment-only sends */
  canSendEmpty?: boolean;
  /** Placeholder text */
  placeholder?: string;
  /** The field's accessible name when it should not follow the placeholder (Imago's composer: "Message Imago"). */
  inputLabel?: string;
  /** Drive ID for mention suggestions */
  driveId?: string;
  /**
   * Drive scope for the `/` command picker, when it differs from the mention
   * picker's `driveId` (defaults to it). MUST be the drive the server resolves
   * this surface's command chips against (`page-chat-turn.ts`): `page.driveId`
   * for an agent turn, the location context's drive for Imago's. Offering a
   * scope the server won't use hands the user commands that fail as
   * `not_found` the moment they're sent.
   */
  commandDriveId?: string;
  /**
   * Surface capability gate (default false): when false, client-handled
   * commands (e.g. /btw) are excluded from the `/` picker. They fire via the
   * composer's pre-send interception, which only some surfaces own — a
   * surface without it (e.g. ChannelInput) would post the literal
   * `/trigger …` text instead of firing the command.
   */
  allowClientHandledCommands?: boolean;
  /** Enable cross-drive mention search */
  crossDrive?: boolean;
  /** Whether the input is disabled */
  disabled?: boolean;
  /** Style variant: 'main' for InputCard context, 'sidebar' for sidebar contrast */
  variant?: 'main' | 'sidebar';
  /** Popup placement: 'top' for suggestions above (docked input), 'bottom' for suggestions below (centered input) */
  popupPlacement?: 'top' | 'bottom';
  /** Handler for pasted image files (vision support) */
  onPasteFiles?: (files: File[]) => void;
  /** Let ⌘B, ⌘I, ⌘E and ⌘⇧L (Ctrl off Apple) format the selection as markdown */
  formattingShortcuts?: boolean;
  /** Additional class names */
  className?: string;
}

export interface ChatTextareaRef {
  /** Clear the input */
  clear: () => void;
  /** Focus the input */
  focus: () => void;
  /** Toggle a markdown format on the selection, or at the caret, and focus the input */
  format: (format: MarkdownFormat) => void;
}

/**
 * ChatTextareaInner - Textarea with mention + slash-command support
 * Must be wrapped in SuggestionProvider
 */
const ChatTextareaInner = forwardRef<ChatTextareaRef, ChatTextareaProps>(
  (
    {
      value,
      onChange,
      onSend,
      canSendEmpty = false,
      placeholder = 'Type your message...',
      inputLabel,
      driveId,
      commandDriveId,
      allowClientHandledCommands = false,
      crossDrive = false,
      disabled = false,
      variant = 'main',
      popupPlacement = 'top',
      onPasteFiles,
      formattingShortcuts = false,
      className,
    },
    ref
  ) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const context = useSuggestionContext();
    // Track IME composition state to prevent accidental sends during predictive text
    const [isComposing, setIsComposing] = useState(false);
    const enterToSend = useEnterToSend();

    // Convert between markdown (parent) and display text (textarea).
    // Tracks both mention tokens and command chips through edits.
    const {
      displayText,
      tokens,
      hasTokens,
      handleDisplayTextChange,
      registerToken,
      getTokens,
    } = useMessageTokens(value, onChange);

    const sharedSurfaceClasses = cn(
      'box-border border-0 whitespace-pre-wrap break-words min-h-[36px] max-h-48',
      '[font-variant-ligatures:none] [font-kerning:none]',
      CHAT_TYPOGRAPHY,
      variant === 'sidebar' ? 'px-2.5 py-2' : 'px-3 py-2',
      'text-foreground',
      className
    );
    const { overlayRef, handleScroll } = useMentionOverlay(
      textareaRef, hasTokens, displayText, sharedSurfaceClasses
    );

    const suggestion = useSuggestion({
      inputRef: textareaRef as React.RefObject<HTMLTextAreaElement>,
      onValueChange: handleDisplayTextChange,
      trigger: '@',
      driveId,
      crossDrive,
      mentionFormat: 'label',
      variant: 'chat',
      popupPlacement,
      mentionRanges: tokens,
      onMentionInserted: registerToken,
    });

    const command = useCommandSuggestion({
      inputRef: textareaRef,
      enabled: !disabled,
      driveId: commandDriveId ?? driveId,
      popupPlacement,
      getTokens,
      enterSelects: enterToSend,
      onValueChange: handleDisplayTextChange,
      onTokenInserted: registerToken,
      allowClientHandledCommands,
    });
    const { syncDisplayText } = command;

    // Keep the command trigger detector in sync with programmatic value
    // changes (clear on send, draft restore, emoji/mention button insertion).
    // User typing flows through handleInput first, making this a no-op.
    useEffect(() => {
      syncDisplayText(displayText);
    }, [displayText, syncDisplayText]);

    const baseId = useId();
    const commandListboxId = `${baseId}-command-listbox`;
    const commandOptionId = useCallback(
      (index: number) => `${baseId}-command-option-${index}`,
      [baseId]
    );

    // Formatting isn't typing: while it edits the field, the pickers don't read it for triggers.
    const isFormattingRef = useRef(false);

    const applyFormat = (format: MarkdownFormat) => {
      const element = textareaRef.current;
      if (!element || element.disabled) return;
      element.focus();

      // Mentions and command chips are formatted whole; an edit inside one would dissolve it.
      const chips = getTokens();
      const text = element.value;
      const selected = { start: element.selectionStart, end: element.selectionEnd };
      const isCaret = selected.start === selected.end;
      for (const chip of chips) {
        if (chip.start < selected.end && selected.end < chip.end) selected.end = chip.end;
        if (chip.start < selected.start && selected.start < chip.end) {
          selected.start = isCaret ? chip.end : chip.start;
        }
      }

      const { edits, selection } = formatMarkdown(text, selected, format);
      const [merged] = mergeEdits(text, edits);
      const coversChip =
        merged !== undefined && chips.some((chip) => chip.start < merged.end && chip.end > merged.start);

      isFormattingRef.current = true;
      try {
        // Last first, so the earlier positions still hold.
        for (const edit of coversChip ? [...edits].reverse() : merged ? [merged] : []) typeEdit(element, edit);
      } finally {
        isFormattingRef.current = false;
      }
      element.setSelectionRange(selection.start, selection.end);
    };

    useImperativeHandle(ref, () => ({
      clear: () => onChange(''),
      focus: () => textareaRef.current?.focus(),
      format: applyFormat,
    }));

    // The command picker only intercepts Enter when it has a selectable item
    // (spec §1.7); with nothing selectable (loading or "No commands match")
    // Enter falls through and sends the literal text, matching pre-command
    // behavior.
    const commandPickerBlocksEnter =
      command.isOpen && !command.loading && command.items.length > 0;

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (formattingShortcuts && !isComposing && !e.nativeEvent.isComposing) {
        const format = FORMATS.find((id) =>
          matchesKeyEvent(resolvePlatformBinding(FORMAT_BINDINGS[id]), e.nativeEvent)
        );
        if (format) {
          e.preventDefault();
          applyFormat(format);
          return;
        }
      }

      // The command picker consumes navigation keys while open (spec §1.7)
      command.handleKeyDown(e);
      if (e.defaultPrevented) return;

      // Let the mention suggestion system handle navigation keys when open
      suggestion.handleKeyDown(e);

      // Send on Enter (without Shift) when suggestions are closed
      // On mobile phones (and iPad with on-screen keyboard), Enter inserts a newline instead;
      // users send via the send button. Desktop and iPad with external keyboard keep Enter-to-send.
      if (!context.isOpen && !commandPickerBlocksEnter && e.key === 'Enter' && !e.shiftKey && enterToSend) {
        // Don't send during IME composition (predictive text, etc.)
        if (isComposing || e.nativeEvent.isComposing) {
          return;
        }
        e.preventDefault();
        if ((value.trim() || canSendEmpty) && !disabled) {
          onSend();
        }
      }
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!onPasteFiles) return;

      const items = e.clipboardData?.items;
      if (!items) return;

      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }

      if (imageFiles.length > 0) {
        e.preventDefault();
        onPasteFiles(imageFiles);
      }
      // If no image files, let normal text paste proceed
    };

    // Combobox wiring for the command picker (spec §9). DOM focus stays in
    // the textarea while the picker is open — there is no inner search field.
    const commandComboboxProps = {
      role: 'combobox' as const,
      'aria-expanded': command.isOpen,
      'aria-haspopup': 'listbox' as const,
      'aria-controls': command.isOpen ? commandListboxId : undefined,
      'aria-activedescendant':
        command.isOpen && command.items.length > 0
          ? commandOptionId(command.selectedIndex)
          : undefined,
    };

    return (
      <div className="relative flex-1 min-w-0 overflow-hidden">
        <textarea
          data-slot="textarea"
          data-testid="chat-textarea"
          aria-label={inputLabel ?? placeholder.replace(/\.\.\.$/, '')}
          ref={textareaRef}
          value={displayText}
          onChange={(e) => {
            if (isFormattingRef.current) {
              handleDisplayTextChange(e.target.value);
              return;
            }
            suggestion.handleValueChange(e.target.value);
            // Command trigger detection needs the native inputType to tell
            // typing insertions from paste/drop/autofill (spec §1.1)
            const inputType =
              e.nativeEvent instanceof InputEvent ? e.nativeEvent.inputType : null;
            command.handleInput(e.target.value, inputType);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onScroll={handleScroll}
          onCompositionStart={() => {
            setIsComposing(true);
            command.handleCompositionStart();
          }}
          onCompositionEnd={() => {
            setIsComposing(false);
            command.handleCompositionEnd();
          }}
          placeholder={placeholder}
          disabled={disabled}
          {...commandComboboxProps}
          className={cn(
            'block field-sizing-content w-full resize-none overflow-auto rounded-md bg-transparent outline-none focus-visible:shadow-none',
            'placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
            variant === 'main' && 'dark:shadow-xs',
            sharedSurfaceClasses,
            hasTokens && [
              'text-transparent caret-foreground selection:text-transparent selection:bg-primary/25',
              // System color remapping would otherwise restore visible native glyphs.
              'forced-colors:forced-color-adjust-none forced-colors:caret-[CanvasText]',
              'forced-colors:selection:bg-[color-mix(in_srgb,Highlight_35%,transparent)]',
            ]
          )}
          rows={1}
        />

        {/* Overlay that renders formatted mentions/command chips on top of the transparent textarea text */}
        {hasTokens && (
          <MentionHighlightOverlay
            ref={overlayRef}
            value={displayText}
            mentions={tokens}
            className={sharedSurfaceClasses}
          />
        )}

        <MentionPickerPortal
          isOpen={context.isOpen}
          position={context.position}
          driveId={driveId}
          crossDrive={crossDrive}
          initialQuery={suggestion.query}
          onSelect={suggestion.actions.selectSuggestion}
          onClose={suggestion.actions.close}
        />

        <>
          <CommandPickerPortal
            isOpen={command.isOpen}
            position={command.position}
            anchorRef={textareaRef}
            items={command.items}
            loading={command.loading}
            loadFailed={command.loadFailed}
            query={command.query}
            selectedIndex={command.selectedIndex}
            onSelect={command.actions.select}
            onSelectionChange={command.actions.setSelectedIndex}
            listboxId={commandListboxId}
            optionId={commandOptionId}
            hasAnyCommands={command.hasAnyCommands}
            onNavigateToSettings={command.actions.close}
            onClose={command.actions.close}
            onDismiss={command.actions.dismiss}
          />
          {/* Polite live region announcing result counts (spec §9) */}
          <span role="status" aria-live="polite" className="sr-only">
            {command.isOpen && !command.loading
              ? commandResultsAnnouncement(command.items.length)
              : ''}
          </span>
        </>
      </div>
    );
  }
);
ChatTextareaInner.displayName = 'ChatTextareaInner';

/**
 * ChatTextarea - Textarea with @ mention and / command support
 *
 * Provides:
 * - Auto-growing textarea
 * - @ mention suggestions with search
 * - / slash-command picker, mid-message and multiple per message
 * - Platform-aware Enter key: sends on desktop/external keyboard, newline on mobile
 * - Cross-drive mention support
 */
export const ChatTextarea = forwardRef<ChatTextareaRef, ChatTextareaProps>(
  (props, ref) => (
    <SuggestionProvider>
      <ChatTextareaInner {...props} ref={ref} />
    </SuggestionProvider>
  )
);
ChatTextarea.displayName = 'ChatTextarea';
