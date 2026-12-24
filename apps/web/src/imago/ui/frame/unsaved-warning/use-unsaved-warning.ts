import { useEffect } from 'react';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { unsavedPageIds } from '../access-revoked/unsaved-text';

/**
 * The browser's own "Leave site?" question when the tab is closed or reloaded and `isUnsaved` says
 * so then. Not in the desktop app: Electron shows no question and would just not close.
 */
function useWarnBeforeUnload(isUnsaved: () => boolean, active = true): void {
  useEffect(() => {
    if (!active || isDesktopPlatform()) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!isUnsaved()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isUnsaved, active]);
}

const hasUnsavedPages = () => unsavedPageIds().length > 0;
const always = () => true;

/** Warns while a code page, a sheet, a canvas or a task list description holds text the server does not have. */
export const useUnsavedPagesWarning = (): void => useWarnBeforeUnload(hasUnsavedPages);

/** Warns while `isTyped`: text that has not reached its page yet, such as a sheet cell being typed in. */
export const useTypedTextWarning = (isTyped: boolean): void => useWarnBeforeUnload(always, isTyped);
