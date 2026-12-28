'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Bold,
  Italic,
  Code,
  List,
  Paperclip,
  Smile,
  AtSign,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { EmojiPicker } from '@/components/ui/emoji-picker';
import { MentionPicker } from '@/components/mentions/MentionPicker';
import type { MentionSuggestion, MentionType } from '@/types/mentions';
import { FORMAT_BINDINGS, type MarkdownFormat } from '@/lib/editor/markdown-format';
import { formatBindingForDisplay, isMacPlatform } from '@/lib/hotkeys/binding';
import { resolvePlatformBinding } from '@/stores/useHotkeyStore';

export interface ChannelInputFooterProps {
  /** Callback when formatting button clicked */
  onFormatClick?: (format: MarkdownFormat) => void;
  /** Callback when attachment button clicked */
  onAttachmentClick?: () => void;
  /** Callback when emoji is selected */
  onEmojiSelect?: (emoji: string) => void;
  /** Callback when a mention suggestion is selected from the picker */
  onMentionSelect?: (suggestion: MentionSuggestion) => void;
  /** Drive ID for scoping mention search */
  driveId?: string;
  /** Enable cross-drive mention search */
  crossDrive?: boolean;
  /** Which mention types to include */
  allowedMentionTypes?: MentionType[];
  /** Whether attachments are supported */
  attachmentsEnabled?: boolean;
  /** Whether input is disabled */
  disabled?: boolean;
  /** Render the "Also send to {parent}" checkbox (thread composer only) */
  alsoSendToParentEnabled?: boolean;
  /** Label shown next to the also-send checkbox (e.g. "Also send to channel") */
  alsoSendToParentLabel?: string;
  /** Current checkbox value */
  alsoSendToParent?: boolean;
  /** Checkbox change handler */
  onAlsoSendToParentChange?: (checked: boolean) => void;
  /** Additional class names */
  className?: string;
}

interface FormatButton {
  id: MarkdownFormat;
  icon: typeof Bold;
  label: string;
}

const FORMAT_BUTTONS: FormatButton[] = [
  { id: 'bold', icon: Bold, label: 'Bold' },
  { id: 'italic', icon: Italic, label: 'Italic' },
  { id: 'code', icon: Code, label: 'Code' },
  { id: 'list', icon: List, label: 'List' },
];

export function ChannelInputFooter({
  onFormatClick,
  onAttachmentClick,
  onEmojiSelect,
  onMentionSelect,
  driveId,
  crossDrive = false,
  allowedMentionTypes,
  attachmentsEnabled = false,
  disabled = false,
  alsoSendToParentEnabled = false,
  alsoSendToParentLabel = 'Also send to channel',
  alsoSendToParent = false,
  onAlsoSendToParentChange,
  className,
}: ChannelInputFooterProps) {
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);


  return (
    <div
      className={cn(
        'flex items-center justify-between',
        'px-3 py-2',
        'border-t border-border/40',
        className,
      )}
    >
      {/* Left group - Formatting & Actions */}
      <div className="flex items-center gap-0.5">
        {/* Formatting popover */}
        <Popover>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className={cn(
                    'h-8 w-8 p-0',
                    'text-muted-foreground hover:text-foreground',
                    'hover:bg-muted/50',
                  )}
                >
                  <Bold className="h-4 w-4" />
                  <span className="sr-only">Formatting</span>
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">Formatting</TooltipContent>
          </Tooltip>
          <PopoverContent
            side="top"
            align="start"
            className="w-auto p-1"
            sideOffset={8}
          >
            <div className="flex items-center gap-0.5">
              {FORMAT_BUTTONS.map((btn) => (
                <Tooltip key={btn.id}>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onFormatClick?.(btn.id)}
                      disabled={disabled}
                      className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
                    >
                      <btn.icon className="h-4 w-4" />
                      <span className="sr-only">{btn.label}</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {btn.label}{' '}
                    <span className="text-muted-foreground ml-1">
                      {formatBindingForDisplay(resolvePlatformBinding(FORMAT_BINDINGS[btn.id]), isMacPlatform())}
                    </span>
                  </TooltipContent>
                </Tooltip>
              ))}
            </div>
          </PopoverContent>
        </Popover>

        {/* Divider */}
        <div className="w-px h-4 bg-border/60 mx-1" />

        {/* Mention picker */}
        {onMentionSelect && driveId ? (
          <Popover open={mentionPickerOpen} onOpenChange={setMentionPickerOpen}>
            <Tooltip>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    className={cn(
                      'h-8 w-8 p-0',
                      'text-muted-foreground hover:text-foreground',
                      'hover:bg-muted/50',
                    )}
                  >
                    <AtSign className="h-4 w-4" />
                    <span className="sr-only">Mention</span>
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent side="top">Mention</TooltipContent>
            </Tooltip>
            <PopoverContent side="top" align="start" className="w-auto p-0" sideOffset={8}>
              <MentionPicker
                driveId={driveId}
                crossDrive={crossDrive}
                allowedTypes={allowedMentionTypes}
                onMentionSelect={(s) => {
                  onMentionSelect(s);
                  setMentionPickerOpen(false);
                }}
              />
            </PopoverContent>
          </Popover>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                className={cn(
                  'h-8 w-8 p-0',
                  'text-muted-foreground hover:text-foreground',
                  'hover:bg-muted/50',
                )}
              >
                <AtSign className="h-4 w-4" />
                <span className="sr-only">Mention</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">Mention</TooltipContent>
          </Tooltip>
        )}

        {/* Emoji picker */}
        <Popover open={emojiPickerOpen} onOpenChange={setEmojiPickerOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className={cn(
                    'h-8 w-8 p-0',
                    'text-muted-foreground hover:text-foreground',
                    'hover:bg-muted/50',
                  )}
                >
                  <Smile className="h-4 w-4" />
                  <span className="sr-only">Emoji</span>
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">Add emoji</TooltipContent>
          </Tooltip>
          <PopoverContent
            side="top"
            align="start"
            className="w-auto p-0"
            sideOffset={8}
          >
            <EmojiPicker
              onEmojiSelect={(emoji) => {
                onEmojiSelect?.(emoji);
                setEmojiPickerOpen(false);
              }}
              showQuickReactions={false}
            />
          </PopoverContent>
        </Popover>
      </div>

      {/* Right group - Attachments + thread also-send toggle */}
      <div className="flex items-center gap-2">
        <span className="hidden text-xs text-muted-foreground sm:inline">
          Enter to send · Shift+Enter for a new line
        </span>
        {alsoSendToParentEnabled && (
          <label
            className={cn(
              'flex items-center gap-1.5 text-xs text-muted-foreground select-none',
              disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            )}
          >
            <input
              type="checkbox"
              data-testid="also-send-to-parent"
              checked={alsoSendToParent}
              disabled={disabled}
              onChange={(e) => onAlsoSendToParentChange?.(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border accent-primary"
            />
            {alsoSendToParentLabel}
          </label>
        )}
        {attachmentsEnabled && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={onAttachmentClick}
                disabled={disabled}
                className={cn(
                  'h-8 w-8 p-0',
                  'text-muted-foreground hover:text-foreground',
                  'hover:bg-muted/50',
                )}
              >
                <Paperclip className="h-4 w-4" />
                <span className="sr-only">Attach files</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">Attach files</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
