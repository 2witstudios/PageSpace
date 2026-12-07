/**
 * The node primitives the daemon injects into the pure core — the machine
 * end of `apps/web/src/lib/env-bridge/crypto.ts`, kept byte-compatible:
 *
 * - `envBridgeHash`: SHA-256, lowercase hex — the `hash` behind `argsHash`
 *   (grant binding, invariant 3) and `resultHash` (invariant 7), and the
 *   digest behind an exact-command approval subject (LEN-4). The server
 *   hashes with exactly this; anything else makes every grant `args_mismatch`
 *   and every result unverifiable.
 * - `ed25519Verify`: Ed25519 over SPKI DER public keys; never throws. Used to
 *   verify grants, revokes, pauses and access-level updates under the server
 *   key pinned at enrollment.
 *
 * Signing with the machine key lives in `keypair.ts`.
 */
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, verify as nodeVerify } from 'node:crypto';
import type { Ed25519Verify, HashBytes, HkdfSha256, HmacSha256 } from './lib-core.js';

export const ENV_BRIDGE_HASH_ALGORITHM = 'sha256';

export const envBridgeHash: HashBytes = (bytes) => createHash(ENV_BRIDGE_HASH_ALGORITHM).update(bytes).digest('hex');

export const ed25519Verify: Ed25519Verify = (message, signature, publicKey) => {
  try {
    return nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
  } catch {
    return false;
  }
};

/**
 * The PTY channel primitives ([D-2], M2) — the machine end of the server's
 * twins in `apps/web/src/lib/env-bridge/crypto.ts`. The pure core
 * (`pty-channel.ts`) derives and checks; these only compute.
 */
export const envBridgeHkdf: HkdfSha256 = (ikm, salt, info, length) => new Uint8Array(hkdfSync('sha256', ikm, salt, info, length));
export const envBridgeHmac: HmacSha256 = (key, message) => new Uint8Array(createHmac('sha256', key).update(message).digest());

/** One ephemeral X25519 key pair for one PTY session. The private half never leaves this closure. */
export interface EphemeralX25519 {
  /** Raw 32-byte public key, base64 — what travels in `pty_opened`. */
  readonly publicKeyB64: string;
  /** The shared secret with the peer's raw base64 public key; `null` for a key node refuses to import. */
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
