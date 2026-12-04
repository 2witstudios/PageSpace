import { app, dialog, type BrowserWindow } from 'electron';
import type { DesktopPermissions } from '@pagespace/lib/env-bridge/desktop-pairing';
import { mainWindow } from './state';

export function bridgeConsentDialog(
  message: string, detail: string, buttons: string[], signal: AbortSignal,
  window: BrowserWindow | null = mainWindow,
) {
  const cancelId = buttons.length - 1;
  if (signal.aborted || window?.isDestroyed()) return Promise.resolve({ response: cancelId });
  const options = { type: 'question' as const, title: 'PageSpace', message, detail, buttons, cancelId, defaultId: cancelId, signal };
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

const choices = [
  ['write', 'Write files', 'Sensitive writes require separate passkey approval.'],
  ['execute', 'Run commands', 'Approved commands run with your privileges and can reach beyond this folder.'],
  ['terminal', 'Open a terminal', 'Opening a terminal requires separate passkey approval. The shell can reach beyond this folder.'],
] as const;

function describePermissions(permissions: DesktopPermissions) {
  return ['Read files: On', ...choices.map(([key, label]) => `${label}: ${permissions[key] ? 'On' : 'Off'}`)].join('\n');
}

export async function reviewBridgePermissions(
  details: { account: string; origin: string; driveName: string; root: string; envId: string },
  current: DesktopPermissions,
  signal: AbortSignal,
) {
  // Tray actions can run while the main window is hidden or minimized.
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  app.focus({ steal: true });
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
  const ask = (message: string, detail: string, buttons: string[]) => bridgeConsentDialog(message, detail, buttons, signal, window);
  const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  const identity = [
    `PageSpace account: ${oneLine(details.account)}`,
    `Deployment: ${oneLine(details.origin)}`,
    `Drive: ${oneLine(details.driveName)} (${details.envId.slice(-6)})`,
    `Folder: ${oneLine(details.root)}`,
  ].join('\n');
  const initial = await ask('Current Desktop permissions', `${identity}\n\n${describePermissions(current)}`, ['Edit permissions', 'Cancel']);
  if (signal.aborted || initial.response !== 0) return null;

  const next = { ...current };
  for (const [key, label, description] of choices) {
    const { response } = await ask(label, `Currently ${current[key] ? 'on' : 'off'}. ${description}`,
      [current[key] ? 'Turn off' : 'Turn on', 'Keep current', 'Cancel']);
    if (signal.aborted || response === 2) return null;
    if (response === 0) next[key] = !current[key];
  }
  if (choices.every(([key]) => current[key] === next[key])) return null;

  const confirmation = await ask('Save Desktop permissions?', [
    identity,
    describePermissions(next),
    'Saving restarts this connection and stops any commands or terminals running through it. The environment’s web settings still apply.',
  ].join('\n\n'), ['Save and reconnect', 'Cancel']);
  return confirmation.response === 0 && !signal.aborted ? next : null;
}
