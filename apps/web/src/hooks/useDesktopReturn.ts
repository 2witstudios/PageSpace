import { useEffect } from 'react';
import { rememberDesktopReturn } from '@/lib/auth/desktop-return';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { arrivedAtSignin } from '@/lib/auth/resolve-signin-next';

/**
 * The desktop app always comes back from a sign-in at its start address. While the sign-in form is
 * up, keep the screen that was asked for, so the first signed-in screen can go on to it
 * (ReturnAfterSignIn). Saved again as the form goes away, by a page load or a link inside the app,
 * so its age counts from then and not from when the form appeared. A recovered session goes to its
 * screen itself, so it leaves nothing.
 */
export function useDesktopReturn(nextPath: string | undefined, recovering: boolean): void {
  useEffect(arrivedAtSignin, []);
  useEffect(() => {
    if (!isDesktopPlatform()) return;
    const save = () => rememberDesktopReturn(recovering ? undefined : nextPath);
    save();
    window.addEventListener('pagehide', save);
    return () => {
      save();
      window.removeEventListener('pagehide', save);
    };
  }, [nextPath, recovering]);
}
