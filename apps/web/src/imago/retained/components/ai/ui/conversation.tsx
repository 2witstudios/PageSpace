"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowDownIcon } from "lucide-react";
import { useCallback, type ComponentProps, useRef, useEffect, useState, type RefObject } from "react";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";

import { WorkspaceReadingPosition } from './use-workspace-reading-position';

/**
 * A reader at the end of the thread stays there when the thread gets shorter: the keyboard opening,
 * the composer growing. StickToBottom follows only its content's size, never its own.
 */
export const HoldEnd = () => {
  const { scrollRef, state } = useStickToBottomContext();
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    let height = scroller.clientHeight;
    const observer = new ResizeObserver(() => {
      const shorter = scroller.clientHeight < height;
      height = scroller.clientHeight;
      if (shorter && height > 0 && state.isAtBottom) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef, state]);
  return null;
};

export type ConversationProps = ComponentProps<typeof StickToBottom> & { readingConversationId?: string };

export const Conversation = ({ className, children, readingConversationId, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn("relative flex-1 overflow-y-hidden", className)}
    // `initial` fires exactly once per mounted content element — the content
    // going 0 -> full height. Animating that scrolls the entire thread past the
    // user from top to bottom every time this mounts: on first open, and on each
    // conversation switch in the main chat, where ChatLayout keys the messages
    // panel by conversationId and so remounts this. (The sidebar's Conversation
    // is not remounted per conversation, so there it only affects first open.)
    // `resize` — every subsequent growth, i.e. normal token streaming — stays
    // smooth so following the stream still reads as motion rather than a snap.
    initial="instant"
    resize="smooth"
    role="log"
    {...props}
  >
    {(context) => (
      <>
        <HoldEnd />
        {readingConversationId && <WorkspaceReadingPosition key={readingConversationId} />}
        {typeof children === 'function' ? children(context) : children}
      </>
    )}
  </StickToBottom>
);

export type ConversationContentProps = ComponentProps<
  typeof StickToBottom.Content
>;

export const ConversationContent = ({
  className,
  ...props
}: ConversationContentProps) => (
  <StickToBottom.Content
    className={cn("flex flex-col gap-8 p-4", className)}
    {...props}
  />
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  return (
    !isAtBottom && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full",
          className
        )}
        onClick={handleScrollToBottom}
        size="icon"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};

/**
 * Hook to access the scroll element ref from use-stick-to-bottom context.
 * Used for integrating virtualized lists with the pinned scroll behavior.
 *
 * Note: The scrollRef may not be immediately available on first render,
 * so consumers should handle null cases gracefully.
 */
export function useConversationScrollRef(): RefObject<HTMLElement | null> {
  const { scrollRef } = useStickToBottomContext();
  const fallbackRef = useRef<HTMLElement | null>(null);
  const [, forceUpdate] = useState({});

  // Force re-render when scrollRef becomes available
  useEffect(() => {
    if (scrollRef?.current && !fallbackRef.current) {
      fallbackRef.current = scrollRef.current;
      forceUpdate({});
    }
  }, [scrollRef]);

  return scrollRef ?? fallbackRef;
}
