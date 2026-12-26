/**
 * Type definitions for Electron API when running in desktop app
 */

import type { MCPConfig, MCPServerStatusInfo, MCPTool, ToolExecutionResult } from './mcp';
import type { DesktopPairingBrowserHandoff, DesktopPairingSurface } from '@pagespace/lib/env-bridge/desktop-pairing';

export interface ElectronAPI {
  getAppUrl: () => Promise<string>;
  setAppUrl: (url: string) => Promise<boolean>;
  onDeepLink: (callback: (url: string) => void) => void;
  onOpenPreferences: (callback: () => void) => void;
  retryConnection: () => Promise<void>;
  on: (channel: string, callback: (...args: unknown[]) => void) => () => void;
  removeAllListeners: (channel: string) => void;
  platform: NodeJS.Platform;
  version: string;
  /**
   * Which desktop app this is — `pagespace` or `coder`. One shell builds both,
   * and each registers its own protocol scheme, so anything constructing a deep
   * link back into the app must resolve the scheme from this rather than
   * assuming `pagespace://`. Absent in older shells; treat that as `pagespace`.
   */
  appVariant?: string;
  localBridge?: { openSetup(driveId: string, surface?: DesktopPairingSurface): Promise<boolean | DesktopPairingBrowserHandoff> };
  auth: {
    /**
     * Gets the opaque session token from Electron's secure storage.
     * Used for Bearer token authentication in Desktop app.
     * @returns Session token string (ps_sess_*) or null if not authenticated
     */
    getSessionToken: () => Promise<string | null>;
    /**
     * Retrieves the full stored session, including device tokens.
     */
    getSession: () => Promise<{
      sessionToken: string;
      csrfToken?: string | null;
      deviceToken?: string | null;
    } | null>;
    /**
     * Begins a desktop-initiated auth flow, recording a single-use state so the
     * returning `pagespace://auth-exchange` deep link is bound to a login this
     * instance actually started (CSRF / session-fixation protection). Call this
     * immediately before triggering any desktop sign-in handoff.
     * @returns The opaque state value, or null if not on desktop / untrusted.
     */
    beginExchange?: () => Promise<string | null>;
    /**
     * Begins a desktop-initiated OAuth flow whose return deep link must carry
     * the state this records. The renderer forwards that state to the server,
     * which echoes it on the return, so this instance completes only the sign-in
     * it started. Present only on shells whose `openExternal` preserves the
     * state; absent on older shells, where the renderer forwards none.
     */
    beginBoundExchange?: () => Promise<string | null>;
    /**
     * Persists the current authentication session in the native secure storage.
     */
    storeSession: (session: {
      sessionToken: string;
      csrfToken?: string | null;
      deviceToken?: string | null;
    }) => Promise<{ success: boolean }>;
    /** Called first in a sign-out, before the server is told: paired computers then stay off even if the app ends meanwhile. Absent in earlier Desktop versions. */
    signingOut?: () => Promise<void>;
    /**
     * Clears authentication data from Electron session.
     * Called during logout.
     */
    /** `'expired'`: the login ended on its own, and paired computers stay connected. Without it: a sign-out. */
    clearAuth: (reason?: 'expired') => Promise<void>;
    /**
     * Returns device metadata used for device token authentication.
     */
    getDeviceInfo: () => Promise<{
      deviceId: string;
      deviceName: string;
      platform: NodeJS.Platform;
      appVersion: string;
      userAgent: string;
    }>;
    /**
     * Opens an OAuth URL in the system browser (allowlisted hostnames only).
     * Used for Google/Apple OAuth on desktop to support passkeys.
     */
    openExternal: (url: string) => Promise<{ success: boolean; error?: string }>;
  };
  /**
   * Passkey lifecycle events emitted from the main process after a
   * `pagespace://passkey-registered` deep link. The credential is already
   * persisted server-side by the time the callback fires — renderers should
   * use this to re-fetch their passkey list, not to mutate auth state.
   */
  passkey: {
    /**
     * Subscribe to `passkey:registered` IPC broadcasts.
     * @returns Unsubscribe function that removes just this listener.
     */
    onRegistered: (callback: () => void) => () => void;
  };
  mcp: {
    getConfig: () => Promise<MCPConfig>;
    updateConfig: (config: MCPConfig) => Promise<{ success: boolean }>;
    startServer: (name: string) => Promise<{ success: boolean; error?: string }>;
    stopServer: (name: string) => Promise<{ success: boolean; error?: string }>;
    restartServer: (name: string) => Promise<{ success: boolean; error?: string }>;
    getServerStatuses: () => Promise<Record<string, MCPServerStatusInfo>>;
    onStatusChange: (callback: (statuses: Record<string, MCPServerStatusInfo>) => void) => () => void;
    // Tool operations (Phase 2)
    getAvailableTools: () => Promise<MCPTool[]>;
    executeTool: (serverName: string, toolName: string, args?: Record<string, unknown>) => Promise<ToolExecutionResult>;
  };
  ws: {
    getStatus: () => Promise<{
      connected: boolean;
      reconnectAttempts: number;
    }>;
  };
  power: {
    /**
     * Gets the current power state from the main process.
     */
    getState: () => Promise<{
      isSuspended: boolean;
      suspendTime: number | null;
      systemIdleTime: number;
    }>;
    /**
     * Listens for system suspend (sleep/hibernate) events.
     * @returns Cleanup function to remove the listener
     */
    onSuspend: (callback: (data: { suspendTime: number }) => void) => () => void;
    /**
     * Listens for system resume (wake from sleep) events.
     * @returns Cleanup function to remove the listener
     */
    onResume: (callback: (data: {
      resumeTime: number;
      sleepDuration: number;
      forceRefresh: boolean;
    }) => void) => () => void;
    /**
     * Listens for screen lock events.
     * @returns Cleanup function to remove the listener
     */
    onLockScreen: (callback: () => void) => () => void;
    /**
     * Listens for screen unlock events.
     * @returns Cleanup function to remove the listener
     */
    onUnlockScreen: (callback: (data: { shouldRefresh: boolean }) => void) => () => void;
  };
  isDesktop: true;
}

declare global {
  interface Window {
    electron?: ElectronAPI;
    isDesktop?: boolean;
  }
}

export {};
