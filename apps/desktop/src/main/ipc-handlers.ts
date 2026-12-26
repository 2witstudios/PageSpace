import * as os from 'node:os';
import { app, ipcMain, session, shell } from 'electron';
import { store } from './store';
import { getAppOrigin, getStartUrl } from './app-url';
import { mainWindow, setCachedSession } from './state';
import { reloadMainWindow } from './window';
import { getMCPManager } from './mcp-manager';
import { getWSClient, shutdownWSClient } from './ws-client';
import { logger } from './logger';
import { getErrorMessage } from './error-utils';
import { clearAuthSession, type StoredAuthSession } from './auth-storage';
import { commitAuthSession, restoreSessionCookie } from './session-cookie';
import { getMachineIdentifier, getOrLoadSession, withAuthSessionMutation } from './auth-session';
import { getPowerState } from './power-monitor';
import { triggerMCPStatusBroadcast } from './mcp-status';
import type { MCPConfig } from '../shared/mcp-types';
import {
  ALLOWED_APP_ORIGINS,
  isAllowedAppUrl,
  isTrustedSenderUrl,
} from '../shared/navigation-guard';
import { recordLocalBridgesSignedOut, startLocalBridgePairing, supportsLocalBridge, withLocalBridgeLoginEnded, withLocalBridgesSignedOut, withLocalBridgesStopped } from './local-bridge';
import { beginAuthExchangeFlow, beginBoundExchangeFlow, consumeAwaitingOpen } from './auth-exchange-state';

const storeAsAny = store as any;

/**
 * True when the IPC was sent by a frame on the trusted app origin (security
 * finding H5). Capability-bearing bridge calls (raw session token, MCP exec,
 * set-app-url) must answer only the trusted origin so an off-origin document
 * cannot abuse the preload bridge. Fails closed when the sender URL is unknown.
 */
function isTrustedSender(event: Electron.IpcMainInvokeEvent): boolean {
  const appOrigin = getAppOrigin();
  if (!appOrigin) return false;
  return isTrustedSenderUrl(event.senderFrame?.url, appOrigin);
}

export function registerIPCHandlers(): void {
  let appUrlSelection = 0;
  ipcMain.handle('get-app-url', () => getStartUrl());

  ipcMain.handle('local-bridge:open-setup', async (event, driveId: unknown, surface: unknown = 'classic') => {
    if (!supportsLocalBridge() || !isTrustedSender(event) || !mainWindow ||
      event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame ||
      typeof driveId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(driveId) ||
      (surface !== 'classic' && surface !== 'imago')) return false;
    return startLocalBridgePairing(driveId, surface);
  });

  ipcMain.handle('set-app-url', async (event, url: string) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked set-app-url from untrusted sender');
      return false;
    }
    // Allowlist-validate the target (security finding H5): never let the
    // renderer persist an arbitrary origin that the shell would load on the
    // next launch. The currently-configured origin is included so an
    // env-configured deployment keeps working.
    const allowlist: readonly string[] = [...ALLOWED_APP_ORIGINS, getAppOrigin()];
    if (typeof url !== 'string' || !isAllowedAppUrl(url, allowlist)) {
      console.warn('[IPC] Blocked set-app-url for non-allowlisted URL:', url);
      return false;
    }
    const selection = ++appUrlSelection;
    const saveSelection = () => {
      if (selection !== appUrlSelection) return false;
      const previousOrigin = getAppOrigin();
      storeAsAny.set('appUrl', url);
      if (getAppOrigin() !== previousOrigin) setCachedSession(undefined);
      return true;
    };
    return new URL(url).origin === getAppOrigin() ? saveSelection() : withLocalBridgesStopped(saveSelection);
  });

  ipcMain.handle('retry-connection', async () => {
    await restoreSessionCookie();
    reloadMainWindow();
  });

  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:is-maximized', () => {
    return mainWindow?.isMaximized() ?? false;
  });

  ipcMain.handle('auth:get-session-token', async (event) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked auth:get-session-token from untrusted sender');
      return null;
    }
    const stored = await getOrLoadSession();
    return isTrustedSender(event) ? stored?.sessionToken ?? null : null;
  });

  ipcMain.handle('auth:get-session', async (event) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked auth:get-session from untrusted sender');
      return null;
    }
    const stored = await getOrLoadSession();
    return isTrustedSender(event) ? stored : null;
  });

  // Begin a desktop-initiated auth flow (security finding L9). Records a
  // single-use, TTL-bounded state so a subsequent pagespace://auth-exchange
  // deep link can be bound to a login this instance actually started. Returns
  // the state so the caller can forward it to the server for strong binding.
  ipcMain.handle('auth:begin-exchange', (event) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked auth:begin-exchange from untrusted sender');
      return null;
    }
    return beginAuthExchangeFlow();
  });

  // Begin an OAuth flow whose return must carry this exact state. The renderer
  // forwards the returned state to the server, which echoes it on the return
  // deep link; the following openExternal preserves it. The presence of this
  // handler is the shell's signal to the renderer that it forwards the state
  // safely — older shells, whose openExternal replaces the state, do not expose
  // it, so the renderer sends none and the return stays on the in-progress gate.
  ipcMain.handle('auth:begin-bound-exchange', (event) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked auth:begin-bound-exchange from untrusted sender');
      return null;
    }
    return beginBoundExchangeFlow();
  });

  ipcMain.handle('auth:store-session', async (event, sessionData: StoredAuthSession) => {
    // Writing a session into native secure storage + the cookie jar is the most
    // capability-bearing bridge call — restrict it to the trusted origin so an
    // off-origin document cannot inject an attacker session (H5).
    if (!isTrustedSender(event)) {
      console.warn('[Auth IPC] Blocked auth:store-session from untrusted sender');
      return { success: false };
    }
    return { success: await commitAuthSession(sessionData, getAppOrigin()) };
  });

  // The owner has just chosen to sign out. The page still has to tell PageSpace, with the login it is ending;
  // that paired computers stay off is kept from this moment, however the rest goes.
  ipcMain.handle('auth:signing-out', async (event) => {
    if (!isTrustedSender(event)) {
      console.warn('[Auth IPC] Blocked auth:signing-out from untrusted sender');
      return;
    }
    await recordLocalBridgesSignedOut();
  });

  // `reason: 'expired'` is a login that ended on its own: paired computers stay connected on their machine keys.
  // Anything else — the owner signing out — stops them, and they stay off when the app starts again.
  ipcMain.handle('auth:clear-auth', async (event, reason?: unknown) => {
    if (!isTrustedSender(event)) {
      console.warn('[Auth IPC] Blocked auth:clear-auth from untrusted sender');
      return;
    }
    try {
      await withAuthSessionMutation(async () => {
        // The connection belongs to the login that ends here; the next sign-in starts a new one.
        shutdownWSClient();
        const whileBridges = reason === 'expired' ? withLocalBridgeLoginEnded : withLocalBridgesSignedOut;
        await whileBridges(async () => {
          await clearAuthSession();
          setCachedSession(null);
          await session.defaultSession.clearStorageData({ storages: ['cookies'] });
        });

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('auth:cleared');
        }

        console.log('[Auth IPC] Auth data cleared successfully');
      });
    } catch (error) {
      console.error('[Auth IPC] Failed to clear auth data:', error);
    }
  });

  ipcMain.handle('auth:get-device-info', async () => {
    return {
      deviceId: getMachineIdentifier(),
      deviceName: os.hostname(),
      platform: process.platform,
      appVersion: app.getVersion(),
      userAgent: `${os.type()} ${os.release()} (${process.arch})`,
    };
  });

  // Open an auth URL in the system browser. Allows:
  //  - OAuth providers over HTTPS (Google, Apple)
  //  - The configured PageSpace app origin on an allowlisted passkey-handoff
  //    path (HTTPS for remote origins, HTTP only for localhost/127.0.0.1 dev)
  const ALLOWED_AUTH_HOSTNAMES = ['accounts.google.com', 'appleid.apple.com'];
  const ALLOWED_PASSKEY_PATHS: ReadonlySet<string> = new Set([
    '/auth/passkey-external',
    '/auth/passkey-register-external',
  ]);

  const isAppOriginMatch = (parsed: URL): boolean => {
    try {
      const appUrl = new URL(getAppOrigin());
      if (parsed.hostname !== appUrl.hostname) return false;
      if (parsed.port !== appUrl.port) return false;
      const isLocal =
        parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol === 'https:') return true;
      if (parsed.protocol === 'http:' && isLocal) return true;
      return false;
    } catch {
      return false;
    }
  };

  ipcMain.handle('auth:open-external', async (_event, url: string) => {
    try {
      const parsed = new URL(url);
      const isOAuthProvider =
        parsed.protocol === 'https:' && ALLOWED_AUTH_HOSTNAMES.includes(parsed.hostname);
      const isPasskeyHandoff =
        ALLOWED_PASSKEY_PATHS.has(parsed.pathname) && isAppOriginMatch(parsed);

      if (!isOAuthProvider && !isPasskeyHandoff) {
        console.warn('[Auth IPC] Blocked open-external for URL not in allowlist:', parsed.hostname, parsed.pathname);
        return { success: false, error: `URL "${parsed.hostname}${parsed.pathname}" is not allowed` };
      }
      // A desktop sign-in completes through the returning pagespace://auth-exchange
      // deep link, so an auth flow must be in progress for it to bind to (L9).
      // That applies to an OAuth provider open and to a passkey sign-in open
      // (/auth/passkey-external), both of which return an exchange code. A passkey
      // registration open (/auth/passkey-register-external) returns through
      // pagespace://passkey-registered and never exchanges a code, so it leaves
      // the exchange flow untouched rather than discarding a sign-in in progress.
      const isPasskeyRegister = parsed.pathname === '/auth/passkey-register-external';
      if (isOAuthProvider) {
        // For an OAuth open that follows a renderer `auth:begin-bound-exchange`,
        // keep the state the renderer recorded and forwarded to the server, so the
        // matched return completes it. Otherwise start a fresh single-use flow
        // rather than reuse any stale pending one.
        if (!consumeAwaitingOpen()) {
          beginAuthExchangeFlow();
        }
      } else if (isPasskeyHandoff && !isPasskeyRegister) {
        // Passkey sign-in: start a fresh single-use flow (the last sign-in
        // started wins).
        beginAuthExchangeFlow();
      }
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      console.error('[Auth IPC] Failed to open external URL:', error);
      return { success: false, error: 'Invalid URL' };
    }
  });

  ipcMain.handle('mcp:get-config', async (event) => {
    logger.debug('mcp:get-config handler called', {});
    // The config may include per-server `env` (e.g. MCP API keys), so restrict
    // the read to the trusted origin (H5), consistent with the token reads.
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:get-config from untrusted sender');
      return { mcpServers: {} };
    }
    const mcpManager = getMCPManager();
    const config = mcpManager.getConfig();
    logger.debug('Returning config to renderer', { config });
    return config;
  });

  ipcMain.handle('mcp:update-config', async (event, config: MCPConfig) => {
    logger.debug('mcp:update-config handler called', {});
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:update-config from untrusted sender');
      return { success: false, error: 'Untrusted sender origin' };
    }
    const mcpManager = getMCPManager();
    try {
      logger.debug('Received config from renderer', { config });
      await mcpManager.updateConfig(config);
      logger.info('Config updated successfully', {});
      return { success: true };
    } catch (error: unknown) {
      logger.error('Failed to update config', { error });
      const message = getErrorMessage(error);
      logger.error('Error message', { errorMessage: message });
      return { success: false, error: message };
    }
  });

  ipcMain.handle('mcp:start-server', async (event, name: string) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:start-server from untrusted sender');
      return { success: false, error: 'Untrusted sender origin' };
    }
    const mcpManager = getMCPManager();
    try {
      await mcpManager.startServer(name);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error) };
    }
  });

  ipcMain.handle('mcp:stop-server', async (event, name: string) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:stop-server from untrusted sender');
      return { success: false, error: 'Untrusted sender origin' };
    }
    const mcpManager = getMCPManager();
    try {
      await mcpManager.stopServer(name);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error) };
    }
  });

  ipcMain.handle('mcp:restart-server', async (event, name: string) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:restart-server from untrusted sender');
      return { success: false, error: 'Untrusted sender origin' };
    }
    const mcpManager = getMCPManager();
    try {
      await mcpManager.restartServer(name);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error) };
    }
  });

  ipcMain.handle('mcp:get-server-statuses', async () => {
    const mcpManager = getMCPManager();
    return mcpManager.getServerStatuses();
  });

  ipcMain.handle('mcp:get-available-tools', async () => {
    try {
      const mcpManager = getMCPManager();
      const tools = mcpManager.getAggregatedTools();
      logger.debug('Returning aggregated tools from all running servers', { toolCount: tools.length });
      return tools;
    } catch (error) {
      logger.error('Failed to get available tools', { error });
      return [];
    }
  });

  ipcMain.handle('mcp:execute-tool', async (event, serverName: string, toolName: string, args: Record<string, unknown>) => {
    if (!isTrustedSender(event)) {
      console.warn('[IPC] Blocked mcp:execute-tool from untrusted sender');
      return { success: false, error: 'Untrusted sender origin' };
    }
    try {
      logger.debug('Executing tool', { serverName, toolName });
      const mcpManager = getMCPManager();
      const result = await mcpManager.executeTool(serverName, toolName, args);
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Tool execution failed', { serverName, toolName, error });
      return {
        success: false,
        error: errorMessage,
      };
    }
  });

  ipcMain.handle('ws:get-status', () => {
    const wsClient = getWSClient();
    if (!wsClient) {
      return {
        connected: false,
        reconnectAttempts: 0,
      };
    }
    return wsClient.getStatus();
  });

  ipcMain.handle('power:get-state', () => {
    return getPowerState();
  });
}

export function setupMCPToolsReadyCallback(): void {
  const mcpManager = getMCPManager();
  mcpManager.setOnToolsReady((serverName: string) => {
    logger.debug('Tools ready callback triggered', { serverName });
    triggerMCPStatusBroadcast();
  });
}
