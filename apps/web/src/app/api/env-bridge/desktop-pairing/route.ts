import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { authHandoffTokens } from '@pagespace/db/schema/auth-handoff-tokens';
import { drives } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { decryptField } from '@pagespace/lib/encryption/field-crypto';
import { loadServerSigningKey } from '@pagespace/lib/auth/env-bridge-signing-key';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { generateUserCode, normalizeUserCode } from '@pagespace/lib/auth/oauth/user-code';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import {
  DESKTOP_PAIRING_CODE_KIND, DESKTOP_PAIRING_KIND, DESKTOP_PAIRING_POLL_GRACE_MS, DESKTOP_PAIRING_TTL_MS,
  desktopPairingDetails, desktopPairingId, desktopPairingProof, desktopPairingUserCode,
} from '@pagespace/lib/env-bridge/desktop-pairing';
import { ACCESS_LEVEL_LABELS, accessLevelSchema } from '@pagespace/lib/env-bridge/access-level';
import { DesktopPairingUnavailable } from '@pagespace/lib/services/drive-envs/drive-envs-store';
import { isLocalMachineOwner } from '@pagespace/lib/permissions/local-environment-access';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { driveEnvLabelSchema } from '@pagespace/lib/drive-envs/env-contract';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { authenticateRequestWithOptions, isAuthError, isPrincipalDriveOwnerOrAdmin } from '@/lib/auth';
import { createEnvInDrive } from '@/lib/drive-envs/drive-envs-runtime';

const driveId = z.string().min(1).max(128);
/**
 * Every action is the signed-in owner's own: a session cookie and the CSRF
 * token are the whole of the authentication (LEN-5). Until 2026-12 `issue`
 * and `approve` also demanded a passkey step-up token and the owner had to
 * have a passkey registered; the founder ruled that out of the flow of work.
 */
const bodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('issue'), driveId }),
  // The level the owner chose in Desktop's ONE consent dialog (LEN-10). A request Desktop starts itself is
  // asked for before that dialog (the browser approval comes first there), so the level is optional here and
  // rides the finalization instead; the review page says so when it is absent.
  z.strictObject({ action: z.literal('start'), driveId, machineName: driveEnvLabelSchema, accessLevel: accessLevelSchema.optional() }),
  z.strictObject({ action: z.literal('review'), userCode: desktopPairingUserCode }),
  z.strictObject({ action: z.literal('deny'), userCode: desktopPairingUserCode }),
  z.strictObject({ action: z.literal('approve'), userCode: desktopPairingUserCode }),
  z.strictObject({ action: z.literal('poll'), userCode: desktopPairingUserCode, deviceCode: desktopPairingId }),
  z.strictObject({ action: z.literal('inspect'), requestId: desktopPairingId }),
  z.strictObject({
    action: z.literal('finalize'), requestId: desktopPairingId,
    machineName: driveEnvLabelSchema, accessLevel: accessLevelSchema,
    machinePublicKey: z.string().length(60), signature: z.string().length(88),
  }),
  z.strictObject({ action: z.literal('status'), driveId, ownerId: z.string().min(1).max(128), envId: z.string().min(1).max(128) }),
]);

const headers = { 'Cache-Control': 'no-store' };
const fail = (error: string, status: number) => Response.json({ error }, { status, headers });
const pairingCodePayload = z.object({
  ownerId: z.string(), origin: z.string(), driveId, machineName: driveEnvLabelSchema, deviceCodeHash: z.string(),
  accessLevel: accessLevelSchema.optional(),
  status: z.enum(['pending', 'approved', 'denied']),
});
/**
 * The level the review page showed ("It will be connected at X"), carried from the code onto the approved
 * handoff (LEN-26). Absent when Desktop started the request before its consent dialog had run.
 */
const reviewedLevel = z.object({ accessLevel: accessLevelSchema.optional() });

function liveCode(userCode: string) {
  return and(
    eq(authHandoffTokens.kind, DESKTOP_PAIRING_CODE_KIND),
    eq(authHandoffTokens.tokenHash, hashToken(normalizeUserCode(userCode))),
    sql`${authHandoffTokens.expiresAt} > clock_timestamp()`,
  );
}

function pendingCode(userCode: string, deviceCodeHash: string) {
  return and(liveCode(userCode),
    sql`${authHandoffTokens.payload}->>'deviceCodeHash' = ${deviceCodeHash}`,
    sql`${authHandoffTokens.payload}->>'status' = 'pending'`);
}

function proveDevice(body: Extract<z.infer<typeof bodySchema>, { action: 'finalize' }>, pairing: z.infer<typeof desktopPairingDetails>) {
  try {
    const der = Buffer.from(body.machinePublicKey, 'base64');
    const signature = Buffer.from(body.signature, 'base64');
    if (der.toString('base64') !== body.machinePublicKey || signature.toString('base64') !== body.signature) return null;
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519') return null;
    const proof = desktopPairingProof({ ...pairing, ...body });
    return verify(null, proof, key, signature) ? `sha256:${createHash('sha256').update(der).digest('hex')}` : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  if (!isLocalEnvsEnabled()) return fail('Local environments are unavailable.', 404);
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'], requireCSRF: true });
    if (isAuthError(auth)) return auth.error;
    if (auth.tokenType !== 'session') return fail('Sign in to PageSpace Desktop.', 401);

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return fail('Invalid Desktop pairing request.', 400);
    const body = parsed.data;
    // Cookie requests have a validated Origin. Desktop supplies its configured
    // origin explicitly so proxies' internal listener addresses never bind a handoff.
    const origin = request.headers.get('origin') ?? new URL(request.url).origin;
    if (body.action !== 'status') {
      const bucket = body.action === 'poll' ? 'desktop-pairing-poll' : 'desktop-pairing';
      const limit = await checkDistributedRateLimit(`${bucket}:${auth.userId}`, { maxAttempts: 40, windowMs: 60_000 });
      if (!limit.allowed) return fail('Too many pairing requests. Try again shortly.', 429);
    }

    if (body.action === 'start') {
      if (!await isPrincipalDriveOwnerOrAdmin(auth, body.driveId)) return fail('You do not have permission to connect a computer to this drive.', 403);
      const userCode = generateUserCode(randomBytes);
      const deviceCode = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + DESKTOP_PAIRING_TTL_MS);
      const inserted = await db.insert(authHandoffTokens).values({
        tokenHash: hashToken(normalizeUserCode(userCode)),
        kind: DESKTOP_PAIRING_CODE_KIND,
        payload: { ownerId: auth.userId, origin, driveId: body.driveId, machineName: body.machineName, ...(body.accessLevel !== undefined && { accessLevel: body.accessLevel }), deviceCodeHash: hashToken(deviceCode), status: 'pending' },
        expiresAt,
      }).onConflictDoNothing().returning({ tokenHash: authHandoffTokens.tokenHash });
      if (!inserted.length) return fail('Could not start this request. Try again.', 503);
      return Response.json({ userCode, deviceCode, expiresAt }, { status: 201, headers });
    }

    const code = 'userCode' in body ? await (async () => {
      const deviceMatch = body.action === 'poll'
        ? sql`${authHandoffTokens.payload}->>'deviceCodeHash' = ${hashToken(body.deviceCode)}` : undefined;
      const [row] = await db.select({ payload: authHandoffTokens.payload, expiresAt: authHandoffTokens.expiresAt })
        .from(authHandoffTokens).where(and(liveCode(body.userCode), deviceMatch)).limit(1);
      const parsedCode = pairingCodePayload.safeParse(row?.payload);
      return parsedCode.success && row ? { ...parsedCode.data, expiresAt: row.expiresAt } : null;
    })() : null;
    if ('userCode' in body && (!code || !isLocalMachineOwner(auth.userId, code) || code.origin !== origin)) {
      return fail('This pairing code is unavailable. Check the code and use the same PageSpace account and deployment.', 410);
    }
    if (body.action === 'poll' && code) return Response.json({ status: code.status }, { headers });
    if ((body.action === 'review' || body.action === 'deny' || body.action === 'approve') && code) {
      if (code.status !== 'pending') {
        return Response.json({ status: code.status }, { headers });
      }
      if (body.action === 'deny') {
        const changed = await db.update(authHandoffTokens).set({ payload: { ...code, status: 'denied' } })
          .where(pendingCode(body.userCode, code.deviceCodeHash)).returning({ tokenHash: authHandoffTokens.tokenHash });
        return changed.length ? Response.json({ status: 'denied' }, { headers }) : fail('This pairing code has already been used.', 410);
      }
      if (body.action === 'review') {
        if (!await isPrincipalDriveOwnerOrAdmin(auth, code.driveId)) return fail('You do not have permission to connect a computer to this drive.', 403);
        const [drive] = await db.select({ name: drives.name }).from(drives)
          .where(and(eq(drives.id, code.driveId), eq(drives.isTrashed, false))).limit(1);
        if (!drive) return fail('The drive is unavailable.', 404);
        // The page names the computer, the drive and what will be possible on it: the level the owner chose in Desktop (LEN-5).
        return Response.json({ machineName: code.machineName, driveId: code.driveId, driveName: drive.name, accessLevel: code.accessLevel }, { headers });
      }
    }

    if (body.action === 'issue' || body.action === 'approve') {
      const issueDriveId = body.action === 'issue' ? body.driveId : code?.driveId;
      if (!issueDriveId) return fail('Start a new pairing request.', 410);
      if (!await isPrincipalDriveOwnerOrAdmin(auth, issueDriveId)) return fail('You no longer have permission to connect a computer to this drive.', 403);

      const [[owner], [drive]] = await Promise.all([
        db.select({ email: users.email }).from(users).where(eq(users.id, auth.userId)).limit(1),
        db.select({ name: drives.name }).from(drives).where(and(eq(drives.id, issueDriveId), eq(drives.isTrashed, false))).limit(1),
      ]);
      if (!owner || !drive) return fail('The account or drive is unavailable.', 404);
      const signingKey = loadServerSigningKey();
      const requestId = randomBytes(32).toString('base64url');
      const envId = createId();
      // The trust snapshot the two ends pin: the machine proves its key against
      // it at finalize. Nothing about the owner's passkeys (LEN-2, ADR 0010).
      // `account` stays as stored (ciphertext): the handoff row holds no readable email, and `inspect` decrypts it.
      const payload = desktopPairingDetails.parse({
        ownerId: auth.userId, account: owner.email, driveId: issueDriveId, driveName: drive.name, origin,
        envId, enrollmentId: `dsk_${envId}`, serverKeyId: signingKey.keyId,
        serverPublicKey: Buffer.from(signingKey.publicKey).toString('base64'),
      });
      if (body.action === 'approve' && code) {
        const changed = await db.transaction(async (tx) => {
          const updated = await tx.update(authHandoffTokens).set({
            payload: { ...code, status: 'approved' },
            expiresAt: new Date(Date.now() + DESKTOP_PAIRING_POLL_GRACE_MS),
          })
            .where(pendingCode(body.userCode, code.deviceCodeHash)).returning({ tokenHash: authHandoffTokens.tokenHash });
          if (!updated.length) return false;
          await tx.insert(authHandoffTokens).values({
            tokenHash: code.deviceCodeHash, kind: DESKTOP_PAIRING_KIND,
            payload: { ...payload, ...(code.accessLevel !== undefined && { accessLevel: code.accessLevel }) },
            expiresAt: new Date(Date.now() + DESKTOP_PAIRING_TTL_MS),
          });
          return true;
        });
        return changed ? Response.json({ status: 'approved' }, { headers }) : fail('This pairing code has already been used.', 410);
      }
      await db.insert(authHandoffTokens).values({
        tokenHash: hashToken(requestId), kind: DESKTOP_PAIRING_KIND, payload,
        expiresAt: new Date(Date.now() + DESKTOP_PAIRING_TTL_MS),
      });
      return Response.json({ requestId }, { headers });
    }

    if (body.action === 'status') {
      if (!isLocalMachineOwner(auth.userId, body)) return fail('Sign in to the same PageSpace account in Desktop.', 403);
      if (!await isPrincipalDriveOwnerOrAdmin(auth, body.driveId)) return fail('This drive is unavailable for this account.', 403);
      const [local] = await db.select({ revokedAt: driveEnvLocal.revokedAt, accessLevel: driveEnvLocal.accessLevel, driveTrashed: drives.isTrashed }).from(driveEnvLocal)
        .innerJoin(driveEnvs, eq(driveEnvLocal.envId, driveEnvs.id))
        .innerJoin(drives, eq(driveEnvs.driveId, drives.id))
        .where(and(
          eq(driveEnvs.driveId, body.driveId), eq(driveEnvs.id, body.envId),
          eq(driveEnvLocal.ownerId, auth.userId), eq(driveEnvLocal.enrollmentId, `dsk_${body.envId}`),
        )).limit(1);
      if (!local) return fail('This computer is unavailable for this account.', 404);
      if (local.driveTrashed) return fail('This drive is in the trash.', 403);
      if (local.revokedAt) return fail('This computer was revoked.', 410);
      // The level PageSpace holds for this computer (LEN-7): `null` for one paired before levels existed.
      // Desktop reads it before asking its owner to choose, so an owner who already chose on the web is not asked twice.
      if (local.accessLevel) return Response.json({ enrolled: true, accessLevel: local.accessLevel }, { headers });
      // Desktop is about to show its consent dialog for a pairing saved earlier, whose own copy of the
      // account can be the stored ciphertext: send the readable one with the answer.
      const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, auth.userId)).limit(1);
      return Response.json({ enrolled: true, accessLevel: null, ...(owner && { account: await decryptField(owner.email) }) }, { headers });
    }

    if (body.action !== 'inspect' && body.action !== 'finalize') return fail('This pairing code is unavailable.', 410);
    const requestHash = hashToken(body.requestId);
    const [row] = await db.select({ payload: authHandoffTokens.payload }).from(authHandoffTokens)
      .where(and(
        eq(authHandoffTokens.tokenHash, requestHash), eq(authHandoffTokens.kind, DESKTOP_PAIRING_KIND),
        sql`${authHandoffTokens.expiresAt} > clock_timestamp()`,
      )).limit(1);
    const details = desktopPairingDetails.safeParse(row?.payload);
    if (!details.success) return fail('This request has expired or was already used. Start a new request in PageSpace.', 410);
    const pairing = details.data;
    if (!isLocalMachineOwner(auth.userId, pairing) || pairing.origin !== origin) {
      return fail('Sign in to the same PageSpace account and deployment in Desktop.', 403);
    }
    const [drive] = await db.select({ id: drives.id }).from(drives)
      .where(and(eq(drives.id, pairing.driveId), eq(drives.isTrashed, false))).limit(1);
    if (!drive || !await isPrincipalDriveOwnerOrAdmin(auth, pairing.driveId)) {
      return fail('You no longer have permission to connect a computer to this drive.', 403);
    }
    if (body.action === 'inspect') return Response.json({ ...pairing, account: await decryptField(pairing.account) }, { headers });

    const fingerprint = proveDevice(body, pairing);
    if (!fingerprint) return fail('Desktop could not prove possession of its device key.', 403);

    // LEN-26: the owner approved the level the review page showed, so the computer is connected at exactly
    // that level or not at all. Nothing is created or consumed here: the handoff stays usable until it
    // expires, so Desktop can finish at the level that was approved.
    const reviewed = reviewedLevel.safeParse(row?.payload);
    const approvedLevel = reviewed.success ? reviewed.data.accessLevel : undefined;
    if (approvedLevel !== undefined && approvedLevel !== body.accessLevel) {
      return fail(`This computer was approved at ${ACCESS_LEVEL_LABELS[approvedLevel]}. Choose ${ACCESS_LEVEL_LABELS[approvedLevel]} in PageSpace Desktop, or start a new request.`, 409);
    }

    // Desktop already persisted this exact trust snapshot. If the server's
    // signing key changed, start a new request so the two ends can never pin
    // different keys.
    const signingKey = loadServerSigningKey();
    if (signingKey.keyId !== pairing.serverKeyId ||
      Buffer.from(signingKey.publicKey).toString('base64') !== pairing.serverPublicKey) return fail('The signing keys changed. Start a new pairing request.', 409);

    // The computer is created at the level the owner chose in Desktop's one
    // consent dialog (LEN-10), signed into the proof above with the device key.
    const result = await createEnvInDrive({
      driveId: pairing.driveId, createdBy: auth.userId, name: `${body.machineName.slice(0, 54)} (${pairing.envId.slice(-6)})`,
      local: {
        ownerId: auth.userId, label: body.machineName, accessLevel: body.accessLevel,
        desktop: {
          requestHash, origin, envId: pairing.envId, enrollmentId: pairing.enrollmentId,
          machinePublicKey: body.machinePublicKey, machineKeyFingerprint: fingerprint,
          serverKeyId: pairing.serverKeyId, accessLevel: body.accessLevel,
        },
      },
    });
    if (!result.ok) {
      if (result.reason === 'org_policy' || result.reason === 'org_lapsed' || result.reason === 'member_cap_reached') {
        return fail(result.message, 403);
      }
      if (result.reason === 'quota_exceeded') return fail('This drive’s plan cannot add another environment.', 403);
      return fail('This drive or environment is unavailable.', 409);
    }
    auditRequest(request, {
      eventType: 'auth.token.created', userId: auth.userId, resourceType: 'drive_env', resourceId: result.env.id,
      details: { route: 'env-bridge/desktop-pairing', kind: 'machine_key_pinned', driveId: pairing.driveId, accessLevel: body.accessLevel },
    });
    return Response.json({ enrolled: true, accessLevel: body.accessLevel }, { status: 201, headers });
  } catch (error) {
    if (error instanceof DesktopPairingUnavailable) return fail('This pairing request expired or was already used.', 410);
    loggers.api.error('Desktop pairing failed', error instanceof Error ? error : new Error(String(error)));
    return fail('PageSpace could not complete Desktop pairing. Try again.', 500);
  }
}
