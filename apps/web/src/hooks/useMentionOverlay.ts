import { useCallback, useLayoutEffect, useRef } from 'react';

export function useMentionOverlay(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  hasTokens: boolean,
  displayText: string,
  surfaceClasses: string
) {
  const overlayRef = useRef<HTMLDivElement>(null);

  const handleScroll = useCallback(() => {
    const textarea = textareaRef.current;
    const overlay = overlayRef.current;
    if (!textarea || !overlay) return;

    // The textarea owns the scrollbar. Its client box excludes the gutter.
    overlay.style.width = `${textarea.clientWidth}px`;
    overlay.style.height = `${textarea.clientHeight}px`;
    overlay.scrollTop = textarea.scrollTop;
    overlay.scrollLeft = textarea.scrollLeft;
  }, [textareaRef]);

  useLayoutEffect(() => {
    handleScroll();
  }, [handleScroll, hasTokens, displayText, surfaceClasses]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!hasTokens || !textarea || typeof ResizeObserver === 'undefined') return;

    // Observe the content box so a scrollbar appearing triggers sync even
    // if the outside dimensions of the textarea stay the same.
    const observer = new ResizeObserver(handleScroll);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [handleScroll, hasTokens, textareaRef]);

  return { overlayRef, handleScroll };
}
