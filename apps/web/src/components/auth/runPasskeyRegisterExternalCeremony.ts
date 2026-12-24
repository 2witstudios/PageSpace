import { startRegistration } from '@simplewebauthn/browser';
import { buildPasskeyRegisteredDeepLink } from './passkeyExternal';

type RegisterOptionsJSON = Parameters<typeof startRegistration>[0]['optionsJSON'];

export interface RunPasskeyRegisterExternalCeremonyInput {
  handoffToken: string;
  deviceName: string;
  /** Which desktop app to notify once the credential is registered. */
  shell?: unknown;
  fetchImpl?: typeof fetch;
}

export type PasskeyRegisterExternalErrorCode = 'ALREADY_REGISTERED' | 'CANCELLED';

export type RunPasskeyRegisterExternalCeremonyResult =
  | { ok: true; deepLink: string }
  | {
      ok: false;
      error: string;
      code?: PasskeyRegisterExternalErrorCode;
      /** The options route refused: this browser is signed in elsewhere. */
      sessionMismatch?: boolean;
      /** A transient failure (e.g. the session couldn't be checked) worth retrying in place. */
      retryable?: boolean;
    };

export const ALREADY_REGISTERED_MESSAGE =
  'A passkey is already registered on this device. To add another, use a different device, a security key, or iCloud Keychain from another Mac or iPhone.';

async function readErrorBody(
  res: Response,
  fallback: string,
): Promise<{ message: string; code?: string; retryable?: boolean }> {
  try {
    const body = (await res.json()) as { error?: string; code?: string; retryable?: boolean };
    return { message: body.error || fallback, code: body.code, retryable: body.retryable };
  } catch {
    return { message: fallback };
  }
}

async function readError(res: Response, fallback: string): Promise<string> {
  return (await readErrorBody(res, fallback)).message;
}

export async function runPasskeyRegisterExternalCeremony(
  input: RunPasskeyRegisterExternalCeremonyInput,
): Promise<RunPasskeyRegisterExternalCeremonyResult> {
  const fetchImpl = input.fetchImpl ?? fetch;

  const optionsRes = await fetchImpl('/api/auth/passkey/register/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handoffToken: input.handoffToken }),
  });
  if (!optionsRes.ok) {
    const { message, code, retryable } = await readErrorBody(
      optionsRes,
      'Failed to fetch registration options',
    );
    if (code === 'SESSION_MISMATCH') {
      return { ok: false, error: message, sessionMismatch: true };
    }
    // A failed session check is the retryable 503; treat any 503 the same.
    return { ok: false, error: message, retryable: retryable === true || optionsRes.status === 503 };
  }
  const { options } = (await optionsRes.json()) as { options: RegisterOptionsJSON };

  let registrationResponse: Awaited<ReturnType<typeof startRegistration>>;
  try {
    registrationResponse = await startRegistration({ optionsJSON: options });
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === 'NotAllowedError') {
        return { ok: false, error: 'Registration was cancelled', code: 'CANCELLED' };
      }
      if (err.name === 'InvalidStateError') {
        return {
          ok: false,
          error: ALREADY_REGISTERED_MESSAGE,
          code: 'ALREADY_REGISTERED',
        };
      }
      return { ok: false, error: err.message };
    }
    return { ok: false, error: 'Registration failed' };
  }

  const verifyRes = await fetchImpl('/api/auth/passkey/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handoffToken: input.handoffToken,
      response: registrationResponse,
      expectedChallenge: options.challenge,
      name: input.deviceName,
    }),
  });
  if (!verifyRes.ok) {
    return { ok: false, error: await readError(verifyRes, 'Registration verification failed') };
  }

  return { ok: true, deepLink: buildPasskeyRegisteredDeepLink(input.shell) };
}
