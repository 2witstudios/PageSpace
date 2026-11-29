import { dialog, shell } from 'electron';
import electronUpdaterPkg from 'electron-updater';
import { setIsQuitting } from './state';
import { destroyTray } from './tray';
import { APP_IDENTITY } from '../shared/current-app-identity';
import {
  initialUpdateState,
  manualCheckOutcome,
  nextUpdateState,
  type UpdateEvent,
  type UpdatePrompt,
} from './update-state';

const { autoUpdater } = electronUpdaterPkg;

const DOWNLOADS_PAGE = 'https://github.com/2witstudios/PageSpace/releases/latest';
const CHECK_INTERVAL = 4 * 60 * 60 * 1000;

let updateState = initialUpdateState;

/** Advance the update state and return the dialog the transition calls for. */
function record(event: UpdateEvent): UpdatePrompt {
  const transition = nextUpdateState(updateState, event);
  updateState = transition.state;
  return transition.prompt;
}

type CheckResult = Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;

/**
 * Start a check without leaving a promise to reject unhandled. Both a failed
 * check and a failed download also arrive through the `error` event, which is
 * where they are reported.
 */
function runCheck(): Promise<CheckResult> {
  return autoUpdater.checkForUpdates().then((result) => {
    result?.downloadPromise?.catch(() => {
      // Reported through the `error` event.
    });
    return result;
  });
}

function showAvailableDialog(version: string): void {
  void dialog.showMessageBox({
    type: 'info',
    title: 'Update Available',
    message: `A new version (${version}) is available and is being downloaded.`,
    detail: 'You will be notified when the download is complete.',
    buttons: ['OK'],
  });
}

function showReadyDialog(version: string): void {
  void dialog
    .showMessageBox({
      type: 'info',
      title: 'Update Ready',
      message: `Version ${version} has been downloaded and is ready to install.`,
      detail: `The update will be installed the next time you restart ${APP_IDENTITY.displayName}.`,
      buttons: ['Restart Now', 'Later'],
      defaultId: 1,
      cancelId: 1,
    })
    .then((result) => {
      if (result.response === 0) {
        setIsQuitting(true);
        destroyTray();
        autoUpdater.quitAndInstall(false, true);
      }
    });
}

function showFailedDialog(error: Error): void {
  void dialog
    .showMessageBox({
      type: 'error',
      title: 'Update Failed',
      message: `The ${APP_IDENTITY.displayName} update could not be downloaded.`,
      detail: error.message || 'Unknown error occurred',
      buttons: ['Open Downloads Page', 'OK'],
      defaultId: 0,
      cancelId: 1,
    })
    .then((result) => {
      if (result.response === 0) {
        void shell.openExternal(DOWNLOADS_PAGE);
      }
    });
}

function showUpToDateDialog(): void {
  void dialog.showMessageBox({
    type: 'info',
    title: 'No Updates',
    message: `You are running the latest version of ${APP_IDENTITY.displayName}.`,
    buttons: ['OK'],
  });
}

export function setupAutoUpdater(): void {
  // Only PageSpace has a publish feed (see the electron-builder configs). Left
  // ungated, every coder launch would poll a release channel that does not
  // exist and surface the failure to the user.
  if (APP_IDENTITY.variant !== 'pagespace') return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  // Listeners first: the first check can emit before it resolves.
  autoUpdater.on('checking-for-update', () => {
    console.log('Checking for updates...');
    record({ type: 'checking' });
  });

  autoUpdater.on('update-not-available', () => {
    console.log('No updates available');
    record({ type: 'not-available' });
  });

  autoUpdater.on('update-available', (info) => {
    console.log('Update available:', info.version);
    if (record({ type: 'available', version: info.version }) === 'available') {
      showAvailableDialog(info.version);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('Update downloaded:', info.version);
    if (record({ type: 'downloaded', version: info.version }) === 'ready') {
      showReadyDialog(info.version);
    }
  });

  autoUpdater.on('error', (error) => {
    console.error('Auto-updater error:', error);
    if (record({ type: 'error' }) === 'failed') {
      showFailedDialog(error);
    }
  });

  // Not checkForUpdatesAndNotify: the dialogs above already tell the user, and
  // its OS notification would repeat the "ready" message.
  const backgroundCheck = (): void => {
    runCheck().catch((error: unknown) => {
      console.error('Background update check failed:', error);
    });
  };

  backgroundCheck();
  setInterval(backgroundCheck, CHECK_INTERVAL);
}

export function checkForUpdates(): void {
  const before = updateState;
  runCheck()
    .then((result) => {
      const outcome = manualCheckOutcome(
        before,
        result
          ? { isUpdateAvailable: result.isUpdateAvailable, version: result.updateInfo.version }
          : null,
      );
      switch (outcome.kind) {
        case 'up-to-date':
          showUpToDateDialog();
          return;
        case 'ready':
          showReadyDialog(outcome.version);
          return;
        case 'downloading':
          showAvailableDialog(outcome.version);
          return;
        case 'announced':
          // The update-available handler has just shown it.
          return;
      }
    })
    .catch((error: unknown) => {
      console.error('Update check failed:', error);
      void dialog.showMessageBox({
        type: 'error',
        title: 'Update Check Failed',
        message: 'Unable to check for updates. Please try again later.',
        detail: error instanceof Error && error.message ? error.message : 'Unknown error occurred',
        buttons: ['OK'],
      });
    });
}
