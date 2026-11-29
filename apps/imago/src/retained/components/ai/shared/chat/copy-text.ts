/**
 * Puts text on the clipboard, and says whether it got there.
 *
 * The async Clipboard API is missing outside a secure context (an on-prem server over plain HTTP)
 * and can reject (no permission, the document lost focus). Either way the older route still
 * works: select the text in a hidden textarea and run the copy command. `container` is where that
 * textarea goes: inside an open menu, so the menu's focus trap does not pull focus away from it.
 */
export async function copyText(text: string, container?: HTMLElement | null): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea route.
  }
  return copyThroughTextarea(text, container?.isConnected ? container : document.body);
}

const copyThroughTextarea = (text: string, container: HTMLElement): boolean => {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  container.appendChild(area);
  try {
    area.focus();
    area.select();
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
};
