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

    // Preserve the textarea's fractional layout size. The difference between
    // its integer box measurements gives the space taken by the scrollbars.
    const { width, height } = textarea.getBoundingClientRect();
    const scrollbarWidth = textarea.offsetWidth - textarea.clientWidth;
    const scrollbarHeight = textarea.offsetHeight - textarea.clientHeight;
    overlay.style.width = `${width - scrollbarWidth}px`;
    overlay.style.height = `${height - scrollbarHeight}px`;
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
