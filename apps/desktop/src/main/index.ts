// MUST stay first: it names the app, which is what decides the userData path
// that ./store and the auth/MCP modules bind to at import time.
import './bootstrap-identity';
import { app, BrowserWindow } from 'electron';
import type { Event } from 'electron';
import { getMCPManager } from './mcp-manager';
import { initializeWSClient, shutdownWSClient } from './ws-client';
import { logger } from './logger';
import { preloadAuthSession } from './auth-session';
import { restoreSessionCookie } from './session-cookie';
import { setupMediaPermissionHandlers } from './media-permissions';
import { createWindow, mainWindow } from './window';
import { createMenu } from './menu';
import { createTray } from './tray';
import { setupPowerMonitor } from './power-monitor';
import { setupProtocolClient, handleDeepLink } from './deep-links';
import { registerIPCHandlers, setupMCPToolsReadyCallback } from './ipc-handlers';
import { startMCPStatusBroadcasting, stopMCPStatusBroadcasting } from './mcp-status';
import { localBridgeQuitReady, prepareLocalBridgeQuit } from './local-bridge';
import { APP_IDENTITY } from '../shared/current-app-identity';

setupProtocolClient();

registerIPCHandlers();

const gotTheLock = app.requestSingleInstanceLock();
let readyForDeepLinks = false;
let queuedDeepLink = process.platform === 'darwin' ? undefined : process.argv.find((arg) => arg.startsWith(APP_IDENTITY.deepLinkPrefix));

function dispatchDeepLink(url: string) {
  if (readyForDeepLinks) void handleDeepLink(url);
  else queuedDeepLink = url;
}

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_event: Event, commandLine: string[]) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    const url = commandLine.find((arg: string) => arg.startsWith(APP_IDENTITY.deepLinkPrefix));
    if (url) dispatchDeepLink(url);
  });
}

app.whenReady().then(async () => {
  await preloadAuthSession();
  await restoreSessionCookie();

  setupMediaPermissionHandlers();

  try {
    const mcpManager = getMCPManager();
    await mcpManager.initialize();
    logger.info('MCP Manager initialized successfully', {});

    setupMCPToolsReadyCallback();

    startMCPStatusBroadcasting();
  } catch (error) {
    logger.error('Failed to initialize MCP Manager', { error });
  }

  createWindow();
  createMenu();
  createTray();
  readyForDeepLinks = true;
  if (queuedDeepLink) {
    dispatchDeepLink(queuedDeepLink);
    queuedDeepLink = undefined;
  }

  setupPowerMonitor();

  initializeWSClient();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      initializeWSClient();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let quitting = false;
app.on('before-quit', async (event) => {
  if (!localBridgeQuitReady) {
    event.preventDefault();
    if (!quitting) {
      quitting = true;
      await prepareLocalBridgeQuit();
      app.quit();
    }
    return;
  }
  stopMCPStatusBroadcasting();

  try {
    shutdownWSClient();
  } catch (error) {
    logger.error('Error shutting down WebSocket client', { error });
  }

  try {
    const mcpManager = getMCPManager();
    await mcpManager.shutdown();
  } catch (error) {
    logger.error('Error shutting down MCP servers', { error });
  }
});

app.on('open-url', (event: Event, url: string) => {
  event.preventDefault();
  dispatchDeepLink(url);
});
