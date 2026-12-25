import { useEffect } from 'react';
import { onPagePersonChange } from '@/lib/auth/session-end';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { unsavedPageIds } from '../access-revoked/unsaved-text';

/**
 * The browser's own "Leave site?" question when the tab is closed or reloaded and `isUnsaved` says
 * so then. Not in the desktop app: Electron shows no question and would just not close. Nor once
 * someone else is signed in: the page is loaded anew for them, and what was typed is not theirs.
 */
function useWarnBeforeUnload(isUnsaved: () => boolean, active = true): void {
  useEffect(() => {
    if (!active || isDesktopPlatform()) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!isUnsaved()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const stop = () => window.removeEventListener('beforeunload', warn);
    window.addEventListener('beforeunload', warn);
    const unfollow = onPagePersonChange(stop);
    return () => {
      unfollow();
      stop();
    };
  }, [isUnsaved, active]);
}

const hasUnsavedPages = () => unsavedPageIds().length > 0;
const always = () => true;

/** Warns while a code page, a sheet, a canvas or a task list description holds text the server does not have. */
export const useUnsavedPagesWarning = (): void => useWarnBeforeUnload(hasUnsavedPages);

/** Warns while `isTyped`: text that has not reached its page yet, such as a sheet cell being typed in. */
export const useTypedTextWarning = (isTyped: boolean): void => useWarnBeforeUnload(always, isTyped);
