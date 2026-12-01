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
import type { Sha256Bytes, VerifyWebauthnSignature } from '@pagespace/lib/env-bridge/owner-approval';
import type { HkdfSha256, HmacSha256 } from '@pagespace/lib/env-bridge/pty-channel';

export const ENV_BRIDGE_HASH_ALGORITHM = 'sha256';

export const envBridgeHash: HashBytes = (bytes) => createHash(ENV_BRIDGE_HASH_ALGORITHM).update(bytes).digest('hex');

/**
 * SHA-256 as BYTES. Distinct from `envBridgeHash` (hex) on purpose: a WebAuthn
 * challenge is compared as base64url of the raw digest, so the owner-approval
 * derivation takes this one. The daemon's `packages/cli/src/env-bridge/crypto.ts`
 * has the byte-identical twin — the two derivations must agree or every click
 * is `challenge_mismatch`.
 */
export const envBridgeSha256: Sha256Bytes = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest());

/**
 * Signature verification for every algorithm a passkey can be registered with
 * (hardening B; Codex P2 on #2599). Each is what `crypto.verify` does natively
 * for that key type: ES256 = ECDSA/SHA-256 over an ASN.1 DER signature, EdDSA =
 * Ed25519 over the raw message (digest `null`), RS256 =
 * RSASSA-PKCS1-v1_5/SHA-256. The COSE → JWK step is pure and lives in the core
 * (`coseToJwk`); this is only the primitive. Never throws: a key node refuses
 * to import, or a malformed signature, is a failed verification, and the gate
 * turns that into `bad_signature`.
 */
export const webauthnVerify: VerifyWebauthnSignature = (message, signature, publicKey) => {
  try {
    if (publicKey.alg === 'EdDSA') {
      return nodeVerify(null, message, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.x }, format: 'jwk' }), signature);
    }
    if (publicKey.alg === 'RS256') {
      return nodeVerify('sha256', message, createPublicKey({ key: { kty: 'RSA', n: publicKey.n, e: publicKey.e }, format: 'jwk' }), signature);
    }
    return nodeVerify('sha256', message, createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: publicKey.x, y: publicKey.y }, format: 'jwk' }), signature);
  } catch {
    return false;
  }
};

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
