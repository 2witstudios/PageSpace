import { app, safeStorage } from 'electron';
import { promises as fs } from 'node:fs';
import * as path from 'path';
import { logger } from './logger';
import { hasErrorCode } from './error-utils';
import { getAppOrigin } from './app-url';

export interface StoredAuthSession {
  /** Opaque session token (ps_sess_*) for authentication */
  sessionToken: string;
  csrfToken?: string | null;
  deviceToken?: string | null;
  origin?: string;
}

let authSessionPath: string | null = null;

function ensureAuthSessionPath(): string {
  if (!authSessionPath) {
    if (!app.isReady()) {
      throw new Error('Application not ready to resolve userData path');
    }
    authSessionPath = path.join(app.getPath('userData'), 'auth-session.bin');
  }
  return authSessionPath;
}

export async function saveAuthSession(sessionData: StoredAuthSession, origin: string): Promise<void> {
  try {
    // Validate session data structure before persisting to filesystem
    if (!sessionData || typeof sessionData !== 'object') {
      throw new Error('Invalid session data: must be an object');
    }
    if (typeof sessionData.sessionToken !== 'string' || sessionData.sessionToken.length === 0) {
      throw new Error('Invalid session data: sessionToken must be a non-empty string');
    }
    // Limit payload size to prevent abuse (session tokens should be < 4KB)
    const payload = JSON.stringify({ ...sessionData, origin });
    if (payload.length > 8192) {
      throw new Error('Session data exceeds maximum allowed size');
    }
    const encryptionAvailable = safeStorage.isEncryptionAvailable();
    const encrypted = encryptionAvailable
      ? safeStorage.encryptString(payload)
      : Buffer.from(payload, 'utf8');

    await fs.writeFile(ensureAuthSessionPath(), encrypted);
    logger.info('[Auth] Session stored securely', {
      encrypted: encryptionAvailable,
      payloadSize: payload.length,
    });
  } catch (error) {
    logger.error('[Auth] Failed to persist session', {
      error,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
    });
    throw error;
  }
}

export async function loadAuthSession(origin = getAppOrigin()): Promise<StoredAuthSession | null> {
  try {
    const filePath = ensureAuthSessionPath();
    const raw = await fs.readFile(filePath);

    let session: StoredAuthSession;

    // FIX: Always try decryption first, regardless of isEncryptionAvailable()
    // On macOS, isEncryptionAvailable() can return different values at different times
    // (Keychain lock state, app launched before login, code signing issues, etc.)
    // If we saved encrypted but isEncryptionAvailable() returns false on load,
    // we'd skip decryption and corrupt the data.
    try {
      // Try decryption first - this handles:
      // 1. Encrypted data when safeStorage is available (normal case)
      // 2. Encrypted data when safeStorage reports unavailable (the bug case)
      const decoded = safeStorage.decryptString(raw);
      session = JSON.parse(decoded) as StoredAuthSession;
      logger.debug('[Auth] Session decrypted successfully');
    } catch {
      // Decryption failed - could be:
      // 1. Plain text data (saved when encryption was unavailable)
      // 2. Keychain locked/unavailable but data is valid encrypted
      // 3. Corrupted data
      const encryptionAvailable = safeStorage.isEncryptionAvailable();
      logger.debug('[Auth] Decryption failed, attempting plain text parse', {
        encryptionAvailable,
      });

      try {
        const decoded = raw.toString('utf8');
        session = JSON.parse(decoded) as StoredAuthSession;
        logger.debug('[Auth] Plain text session loaded successfully');
      } catch {
        // A read can race a fresh sign-in. Let the next write replace an
        // unreadable record rather than unlinking a file that may have changed.
        logger.warn('[Auth] Could not read the saved session', { encryptionAvailable });
        return null;
      }
    }

    // Older records have no provenance. The current deployment must issue a new session.
    return session?.origin === origin && typeof session.sessionToken === 'string' && session.sessionToken ? session : null;
  } catch (error: unknown) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null;
    }
    logger.error('[Auth] Failed to load session', { error });
    return null;
  }
}

export async function clearAuthSession(): Promise<void> {
  try {
    await fs.unlink(ensureAuthSessionPath());
  } catch (error: unknown) {
    if (!hasErrorCode(error, 'ENOENT')) {
      logger.error('[Auth] Failed to clear stored session', { error });
    }
  }
}
