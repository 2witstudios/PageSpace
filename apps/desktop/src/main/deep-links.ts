import { app } from 'electron';
import * as path from 'path';
import { commitAuthSession } from './session-cookie';
import { mainWindow } from './state';
import { getAppOrigin, getStartUrl } from './app-url';
import { APP_IDENTITY } from '../shared/current-app-identity';
import { logger } from './logger';
import { handlePasskeyRegistered as handlePasskeyRegisteredPure } from './passkey-deep-link';
import { createWindow } from './window';
import { pairLocalBridge } from './local-bridge';
import { readLocalPairingLink } from '../shared/local-pairing-link';
import {
  evaluateAuthExchangeBinding,
  peekAuthExchange,
  clearAuthExchangeState,
} from './auth-exchange-state';

export function setupProtocolClient(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(APP_IDENTITY.protocolScheme, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient(APP_IDENTITY.protocolScheme);
  }
}

async function handleAuthExchange(url: string): Promise<boolean> {
  try {
    const urlObj = new URL(url);

    if (urlObj.protocol !== APP_IDENTITY.deepLinkScheme || urlObj.host !== 'auth-exchange') {
      return false;
    }

    const code = urlObj.searchParams.get('code');
    const provider = urlObj.searchParams.get('provider') || 'unknown';
    const isNewUser = urlObj.searchParams.get('isNewUser') === 'true';
    const receivedState = urlObj.searchParams.get('state');

    if (!code) {
      logger.error('[Auth Exchange] Missing code in deep link');
      mainWindow?.webContents.send('auth-error', { error: 'Missing exchange code' });
      return true;
    }

    // CSRF / session-fixation guard (security finding L9): only honor an
    // exchange that this app instance actually started. An unsolicited deep
    // link (no auth flow in progress) — or one whose state does not match the
    // in-progress flow — is rejected before any token-bearing request is made.
    const pendingExchange = peekAuthExchange();
    const decision = evaluateAuthExchangeBinding(receivedState, pendingExchange?.state ?? null, {
      requireState: pendingExchange?.required ?? false,
    });
    if (!decision.accepted) {
      logger.warn('[Auth Exchange] Rejected unbound exchange deep link', {
        provider,
        reason: decision.reason,
      });
      // A state-required flow whose return carries no state is most often the
      // person's own earlier sign-in, superseded by a newer one started in this
      // app (there is a single in-progress slot, last-started-wins). Tell them to
      // start again rather than imply the request was hostile. Every other
      // refusal (no flow in progress, or a non-matching state) is treated as an
      // unexpected request.
      const error =
        decision.reason === 'state-required-missing'
          ? 'That sign-in could not be completed. Please start sign-in again.'
          : 'Unexpected sign-in request was blocked';
      mainWindow?.webContents.send('auth-error', { error });
      return true;
    }
    // Single-use: consume the in-progress flow now that it is accepted.
    clearAuthExchangeState();

    logger.info('[Auth Exchange] Processing OAuth exchange', { provider });

    const baseUrl = getAppOrigin();

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/auth/desktop/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
    } catch (fetchError) {
      clearTimeout(timeoutId);
      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        logger.error('[Auth Exchange] Request timed out');
        mainWindow?.webContents.send('auth-error', {
          error: 'Authentication request timed out',
        });
        return true;
      }
      throw fetchError;
    }

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: 'Exchange failed' })) as { error?: string };
      logger.error('[Auth Exchange] Exchange failed', {
        status: response.status,
        error: errorData.error,
      });
      mainWindow?.webContents.send('auth-error', {
        error: errorData.error || 'Failed to complete authentication',
      });
      return true;
    }

    const tokens = await response.json() as Partial<{
      sessionToken: string;
      csrfToken: string;
      deviceToken: string;
    }> | null;

    if (
      typeof tokens?.sessionToken !== 'string' || !tokens.sessionToken ||
      typeof tokens?.csrfToken !== 'string' || !tokens.csrfToken ||
      typeof tokens?.deviceToken !== 'string' || !tokens.deviceToken
    ) {
      logger.error('[Auth Exchange] Invalid token response', {
        hasSessionToken: !!tokens?.sessionToken,
        hasCsrfToken: !!tokens?.csrfToken,
        hasDeviceToken: !!tokens?.deviceToken,
      });
      mainWindow?.webContents.send('auth-error', {
        error: 'Invalid authentication response from server',
      });
      return true;
    }

    if (!await commitAuthSession({
      sessionToken: tokens.sessionToken,
      csrfToken: tokens.csrfToken,
      deviceToken: tokens.deviceToken,
    }, baseUrl)) {
      return true;
    }

    logger.info('[Auth Exchange] OAuth exchange successful', { provider });

    const landingUrl = new URL(getStartUrl());
    landingUrl.searchParams.set('auth', 'success');
    if (isNewUser) {
      landingUrl.searchParams.set('isNewUser', 'true');
    }
    mainWindow?.loadURL(landingUrl.toString());

    return true;
  } catch (error) {
    logger.error('[Auth Exchange] Unexpected error', { error });
    mainWindow?.webContents.send('auth-error', {
      error: 'Authentication failed unexpectedly',
    });
    return true;
  }
}

function handlePasskeyRegistered(url: string): boolean {
  return handlePasskeyRegisteredPure(url, {
    focusWindow: () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        return;
      }
      // macOS: all windows closed while app lives in dock. Spawn one so the
      // renderer can receive the broadcast — otherwise the deep link would be
      // silently consumed.
      createWindow();
    },
    sendToRenderer: (channel) => {
      const target = mainWindow;
      if (!target) {
        logger.error('[Passkey Deep Link] No main window available after focus');
        return;
      }
      if (target.webContents.isLoading()) {
        target.webContents.once('did-finish-load', () => {
          target.webContents.send(channel);
        });
        return;
      }
      target.webContents.send(channel);
    },
    logger,
  });
}

function handleAuthError(url: string): boolean {
  try {
    const urlObj = new URL(url);
    if (urlObj.host !== 'auth-error') return false;

    // Reports the error and leaves any in-progress exchange flow unchanged. The
    // flow is consumed only on a matching return; a return with a wrong or
    // missing state is refused and the flow simply expires with its TTL.
    const error = urlObj.searchParams.get('error') || 'Authentication failed';
    logger.warn('[Auth Error] OAuth error received via deep link', { error });
    mainWindow?.webContents.send('auth-error', { error });
    return true;
  } catch {
    return false;
  }
}

export async function handleDeepLink(url: string): Promise<void> {
  const pairingId = readLocalPairingLink(url, APP_IDENTITY.deepLinkScheme);
  if (pairingId) {
    await pairLocalBridge(pairingId);
    return;
  }
  if (await handleAuthExchange(url)) return;
  if (handleAuthError(url)) return;
  if (handlePasskeyRegistered(url)) return;

  if (mainWindow) {
    mainWindow.webContents.send('deep-link', url);
  }
}
