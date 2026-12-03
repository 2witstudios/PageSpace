import { dialog, shell } from 'electron';
import electronUpdaterPkg from 'electron-updater';
import { prepareLocalBridgeQuit } from './local-bridge';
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
 * Start a check. Failures are told apart by which promise rejects, not by the
 * `error` event, which fires for both and cannot say which: the returned
 * promise rejecting is a failed check (callers decide whether to say so), and
 * the check's download promise rejecting is a failed download of the version
 * it found.
 */
function runCheck(): Promise<CheckResult> {
  return autoUpdater.checkForUpdates().then((result) => {
    const download = result?.downloadPromise;
    if (result && download) {
      const { version } = result.updateInfo;
      download.catch((error: unknown) => {
        if (record({ type: 'download-failed', version }) === 'failed') {
          showFailedDialog(error);
        }
      });
    }
    return result;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Unknown error occurred';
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
    .then(async (result) => {
      if (result.response === 0) {
        await prepareLocalBridgeQuit();
        destroyTray();
        autoUpdater.quitAndInstall(false, true);
      }
    });
}

function showFailedDialog(error: unknown): void {
  void dialog
    .showMessageBox({
      type: 'error',
      title: 'Update Failed',
      message: `The ${APP_IDENTITY.displayName} update could not be downloaded.`,
      detail: errorMessage(error),
      buttons: ['Open Downloads Page', 'OK'],
      defaultId: 0,
      cancelId: 1,
    })
    .then((result) => {
      if (result.response === 0) {
        shell.openExternal(DOWNLOADS_PAGE).catch((openError: unknown) => {
          console.error('Could not open the downloads page:', openError);
        });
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
  });

  autoUpdater.on('update-not-available', () => {
    console.log('No updates available');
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

  // Logged only: runCheck attributes each failure to the check or the
  // download that produced it, and reports the downloads.
  autoUpdater.on('error', (error) => {
    console.error('Auto-updater error:', error);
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
        updateState,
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
        case 'handled':
          // The event handlers have already told the user during this check.
          return;
      }
    })
    .catch((error: unknown) => {
      console.error('Update check failed:', error);
      void dialog.showMessageBox({
        type: 'error',
        title: 'Update Check Failed',
        message: 'Unable to check for updates. Please try again later.',
        detail: errorMessage(error),
        buttons: ['OK'],
      });
    });
}
