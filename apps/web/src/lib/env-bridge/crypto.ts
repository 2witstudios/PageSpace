/**
 * The node primitives the env bridge injects into the pure core. ONE place, so
 * the server hashes and verifies with exactly what the daemon (t08) is
 * documented to use:
 *
 * - `envBridgeHash`: SHA-256, lowercase hex. This is the `hash` behind
 *   `argsHash` (grant binding, invariant 3) and `resultHash` (invariant 7).
 *   The daemon MUST use the same algorithm and encoding or every grant is
 *   `args_mismatch` and every result `unverified_result`.
 * - `ed25519Verify`: Ed25519 over SPKI DER public keys, never throws.
 */
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, verify as nodeVerify } from 'crypto';
import type { Ed25519Verify, HashBytes } from '@pagespace/lib/env-bridge/grant';
import { decodeBase64 } from '@pagespace/lib/env-bridge/grant';
import type { HkdfSha256, HmacSha256 } from '@pagespace/lib/env-bridge/pty-channel';

export const ENV_BRIDGE_HASH_ALGORITHM = 'sha256';

export const envBridgeHash: HashBytes = (bytes) => createHash(ENV_BRIDGE_HASH_ALGORITHM).update(bytes).digest('hex');

export const ed25519Verify: Ed25519Verify = (message, signature, publicKey) => {
  try {
    return nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
  } catch {
    return false;
  }
};

/** A pinned machine key as stored (base64 SPKI DER) → bytes, or null when the row is unusable. */
export function decodePinnedPublicKey(base64Spki: string | null): Uint8Array | null {
  if (base64Spki === null) return null;
  return decodeBase64(base64Spki);
}

/**
 * The PTY channel primitives ([D-2], M2) — the server twins of the daemon's
 * (`packages/cli/src/env-bridge/crypto.ts`). The pure core
 * (`pty-channel.ts`) derives and checks; these only compute.
 */
export const envBridgeHkdf: HkdfSha256 = (ikm, salt, info, length) => new Uint8Array(hkdfSync('sha256', ikm, salt, info, length));
export const envBridgeHmac: HmacSha256 = (key, message) => new Uint8Array(createHmac('sha256', key).update(message).digest());

/** One ephemeral X25519 key pair for one terminal. The private half never leaves this closure (or this process). */
export interface EphemeralX25519 {
  /** Raw 32-byte public key, base64 — what travels in `grant_pty_open`. */
  readonly publicKeyB64: string;
  /** The shared secret with the machine's raw base64 key; `null` for a key node refuses to import. */
  agree(peerPublicKeyB64: string): Uint8Array | null;
}

export function createEphemeralX25519(): EphemeralX25519 {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const publicKeyB64 = Buffer.from(String(jwk.x), 'base64url').toString('base64');
  return {
    publicKeyB64,
    agree(peerPublicKeyB64) {
      try {
        const x = Buffer.from(peerPublicKeyB64, 'base64').toString('base64url');
        const peer = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
        return new Uint8Array(diffieHellman({ privateKey, publicKey: peer }));
      } catch {
        return null;
      }
    },
  };
}
