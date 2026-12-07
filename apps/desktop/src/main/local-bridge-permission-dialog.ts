import { app, dialog, type BrowserWindow } from 'electron';
import { ACCESS_LEVELS, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { desktopConsent, type desktopConsentContent } from '@pagespace/lib/env-bridge/desktop-pairing';
import { mainWindow } from './state';

type ConsentContent = ReturnType<typeof desktopConsentContent>;

export function bridgeConsentDialog(
  message: string, detail: string, buttons: string[], signal: AbortSignal,
  window: BrowserWindow | null = mainWindow, defaultId?: number,
) {
  const cancelId = buttons.length - 1;
  if (signal.aborted || window?.isDestroyed()) return Promise.resolve({ response: cancelId });
  const options = { type: 'question' as const, title: 'PageSpace', message, detail, buttons, cancelId, defaultId: defaultId ?? cancelId, signal };
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

/** The native helper's answer, strictly read: one of the three levels, or `null` for anything else. */
export function parseDesktopConsent(raw: string | null): AccessLevel | null {
  if (raw === null) return null;
  try {
    const parsed = desktopConsent.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.accessLevel : null;
  } catch {
    return null;
  }
}

/**
 * Windows: the ONE consent dialog (LEN-10) as a message box — the account, the
 * deployment, the drive, the folder, and the three levels as its buttons, with
 * Ask me the default. Choosing Full access asks to confirm it ONCE, with the
 * warning that names the consequence. `null` when the owner cancels.
 */
export async function windowsBridgeConsent(content: ConsentContent, signal: AbortSignal): Promise<AccessLevel | null> {
  // Tray actions can run while the main window is hidden or minimized.
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  app.focus({ steal: true });
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
  const detail = [
    ...content.identity, '', content.question, '',
    ...content.levels.map(({ label, summary }) => `${label}: ${summary}`), '',
    content.footnote,
  ].join('\n');
  const pick = await bridgeConsentDialog(content.title, detail, [...content.levels.map(({ label }) => label), 'Cancel'], signal, window, content.levels.findIndex(({ level }) => level === content.defaultLevel));
  if (signal.aborted || pick.response >= content.levels.length) return null;
  const level = content.levels[pick.response]?.level;
  if (level === undefined || !ACCESS_LEVELS.includes(level)) return null;
  if (level === 'full_access') {
    const confirmation = await bridgeConsentDialog('Give this computer Full access?', content.fullAccessWarning, ['Give Full access', 'Cancel'], signal, window);
    if (signal.aborted || confirmation.response !== 0) return null;
  }
  return level;
}

/**
 * The consent dialogs that can be open, one slot per computer (LEN-28). Removing a computer abandons only
 * its own dialog; a sign-out or quit abandons them all. Each dialog closes only its own slot, so one that
 * ends late never frees a newer dialog for the same computer.
 */
export function createPermissionDialogs() {
  const open = new Map<string, AbortController>();
  return {
    open(envId: string) {
      const controller = new AbortController();
      open.set(envId, controller);
      return controller;
    },
    close(envId: string, controller: AbortController) {
      if (open.get(envId) === controller) open.delete(envId);
    },
    abort(envId: string) {
      open.get(envId)?.abort();
    },
    abortAll() {
      for (const controller of open.values()) controller.abort();
    },
    isOpen() {
      return open.size > 0;
    },
  };
}
