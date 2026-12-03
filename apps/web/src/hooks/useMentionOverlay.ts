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

    overlay.scrollTop = textarea.scrollTop;
    overlay.scrollLeft = textarea.scrollLeft;
  }, [textareaRef]);

  const syncViewport = useCallback((contentRect?: DOMRectReadOnly) => {
    const textarea = textareaRef.current;
    const overlay = overlayRef.current;
    if (!textarea || !overlay) return;

    // Layout dimensions stay in the textarea's CSS coordinate space, even
    // when the composer is scaled. The observed content box excludes the
    // scrollbar and retains the full fractional precision of the layout.
    const style = getComputedStyle(textarea);
    const width = contentRect
      ? contentRect.width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
      : (parseFloat(style.width) || textarea.offsetWidth) - (textarea.offsetWidth - textarea.clientWidth);
    const height = contentRect
      ? contentRect.height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      : (parseFloat(style.height) || textarea.offsetHeight) - (textarea.offsetHeight - textarea.clientHeight);
    overlay.style.width = `${width}px`;
    overlay.style.height = `${height}px`;
    handleScroll();
  }, [handleScroll, textareaRef]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') {
      syncViewport();
    } else {
      handleScroll();
    }
  }, [handleScroll, syncViewport, hasTokens, displayText, surfaceClasses]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!hasTokens || !textarea || typeof ResizeObserver === 'undefined') return;

    // Observe the content box so a scrollbar appearing triggers sync even
    // if the outside dimensions of the textarea stay the same.
    syncViewport();
    const observer = new ResizeObserver(([entry]) => syncViewport(entry.contentRect));
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [syncViewport, hasTokens, surfaceClasses, textareaRef]);

  return { overlayRef, handleScroll };
}
