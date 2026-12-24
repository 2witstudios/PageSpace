import { pgTable, text, timestamp, integer, bigint, index, uniqueIndex, pgEnum, real, boolean, check } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';

export const userRole = pgEnum('UserRole', ['user', 'admin']);
export const authProvider = pgEnum('AuthProvider', ['email', 'google', 'apple']);
export const platformType = pgEnum('PlatformType', ['web', 'desktop', 'ios', 'android']);
// ADR 0008 Decision 1: the one discriminator between humans and agents. `human`
// is the default so every existing row is a human without a backfill. Mirrors
// ACCOUNT_TYPES in @pagespace/lib/auth/agent/account-type.
export const accountType = pgEnum('AccountType', ['human', 'agent']);

export const users = pgTable('users', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  // `name` and `email` hold AES-256-GCM ciphertext at rest (GDPR #965). Email
  // equality lookups + uniqueness run against `emailBidx` (deterministic HMAC
  // blind index) instead of the raw email value. See
  // docs/security/pii-encryption-design.md.
  name: text('name').notNull(),
  email: text('email').unique().notNull(),
  // Deterministic blind index of the normalized email — unique, queryable.
  // Nullable during backfill; becomes the canonical lookup key once populated.
  emailBidx: text('emailBidx'),
  emailVerified: timestamp('emailVerified', { mode: 'date' }),
  image: text('image'),

  googleId: text('googleId').unique(),
  appleId: text('appleId').unique(),
  provider: authProvider('provider').default('email').notNull(),
  accountType: accountType('accountType').default('human').notNull(),
  tokenVersion: integer('tokenVersion').default(0).notNull(),
  role: userRole('role').default('user').notNull(),
  adminRoleVersion: integer('adminRoleVersion').default(0).notNull(),
  currentAiProvider: text('currentAiProvider').default('zai').notNull(),
  currentAiModel: text('currentAiModel').default('z-ai/glm-5.3-flash').notNull(),
  // Chosen OpenRouter image-generation model (null = none configured → tool uses the
  // system default). Deliberately separate from currentAiModel: image generation is a
  // tool, not the chat model, and is never shown in the model selector.
  imageGenerationModel: text('imageGenerationModel'),
  // Storage tracking fields (quota/tier now computed from subscriptionTier).
  // storageUsedBytes is a CACHE, not a source of truth: the authoritative value
  // is SUM(files.sizeBytes) over files.createdBy = this user (the charge basis).
  // It exists so quota checks don't pay an aggregate per upload, and it is kept
  // honest by the scheduled reconcile (api/cron/reconcile-storage →
  // reconcileAllStorageUsage), which rewrites it from the files rows when it
  // drifts. Never treat a read of this column as exact (#2155).
  //
  // bigint/mode:'number', NOT real (#2225 review): `real` is IEEE-754 single
  // precision, exact only up to 2^24 (~16 MiB) — past that, storing an exact
  // byte count can round to an adjacent representable float, permanently
  // differing from the BIGINT-exact `files.sizeBytes` sum by more than the
  // reconcile's 1-byte tolerance. That made every correction round straight
  // back to the same (still-wrong) value, so any user over ~16 MiB would
  // re-flag as drifted and get "corrected" every single cron tick forever,
  // never converging. Mirrors `files.sizeBytes`'s bigint/number pattern below.
  storageUsedBytes: bigint('storageUsedBytes', { mode: 'number' }).default(0).notNull(),
  // @deprecated (#2154) — superseded by the TTL'd `pending_uploads` table
  // (packages/db/src/schema/storage.ts); no application code reads or writes
  // this column anymore. Kept in the schema (not dropped) because deploys run
  // migrations BEFORE the new app image takes traffic
  // (.github/workflows/docker-images.yml: "Run migrations" precedes "Deploy
  // web"), so dropping it in the SAME migration as this cutover would 500
  // every upload presign/complete/cancel request served by the still-running
  // OLD image during the rollout window. Drop in a follow-up migration once
  // this deploy has fully rolled out and no old image can still write it.
  activeUploads: integer('activeUploads').default(0).notNull(),
  lastStorageCalculated: timestamp('lastStorageCalculated', { mode: 'date' }),
  // Subscription fields
  stripeCustomerId: text('stripeCustomerId').unique(),
  // Untyped text; the canonical vocabulary is SubscriptionTier in
  // @pagespace/lib/billing/subscription-tiers (TIERS). This is a denormalized
  // CACHE of the subscriptions table — see subscription-tier-sync.ts for the
  // single write-through derivation and subscription-tier-reconcile.ts for the
  // periodic drift repair. Personal rows support only Free/Pro; org entitlements
  // come from org_subscriptions, never this column.
  subscriptionTier: text('subscriptionTier').default('free').notNull(),
  tosAcceptedAt: timestamp('tosAcceptedAt', { mode: 'date' }),
  // Account lockout fields
  failedLoginAttempts: integer('failedLoginAttempts').default(0).notNull(),
  lockedUntil: timestamp('lockedUntil', { mode: 'date' }),
  // Account suspension (administrative action)
  suspendedAt: timestamp('suspendedAt', { mode: 'date' }),
  suspendedReason: text('suspendedReason'),
  // User timezone for correct time-of-day calculations (IANA timezone, e.g., "America/New_York")
  timezone: text('timezone'),
  /**
   * Where `timezone` came from (SLP-2.4): 'browser' = saved from the browser's Intl value on app
   * load, and kept in step with it; 'manual' = the person picked it in Settings, so app load never
   * overwrites it. NULL = legacy (written by Pulse refresh), treated like 'browser'.
   */
  timezoneSource: text('timezoneSource'),
  /**
   * Stamped once the starter skills (see packages/lib/src/commands/starter-skills.ts)
   * have been installed into this user's Home drive. NULL = never installed.
   *
   * This is a high-water mark, not a mirror of the commands table: the installer
   * must never resurrect a starter the user deliberately deleted, and the
   * backfill script must be safely re-runnable after a partial failure. Checking
   * "does a command with this trigger exist?" alone would fail both.
   */
  starterSkillsInstalledAt: timestamp('starterSkillsInstalledAt', { mode: 'date' }),
  /**
   * When the user finished (or dismissed) first-run onboarding. NULL means the
   * flow has never run to completion for them.
   *
   * Migration 0280 stamps every row that exists at migration time, so from that
   * point on NULL means genuinely new. That backfill lives in the migration
   * rather than a standalone script precisely because a script would never run
   * on self-hosted upgrades (docker-compose runs `db:migrate` and nothing else)
   * and could race accounts created while it walked the table.
   *
   * Read it through `getOnboardingState`, never as a bare null check.
   */
  onboardingCompletedAt: timestamp('onboardingCompletedAt', { mode: 'date' }),
  /**
   * The conversation with the person's own Imago that is their first one: "started",
   * where `onboardingCompletedAt` is "finished or skipped". NULL = not started.
   *
   * A SOFT link with no foreign key: `conversations` already references `users`, and a
   * stale id is harmless because it is always re-checked against a live conversation of
   * theirs. Read and write it through packages/lib/src/onboarding/onboarding-state.ts.
   */
  onboardingConversationId: text('onboardingConversationId'),
  /**
   * When the person dismissed the one-time "PageSpace has a new look" card shown
   * after the switch to Imago (IMX-1.8). NULL = not dismissed. People who finish
   * first-run onboarding after the switch get it stamped with their completion,
   * since they never knew the old interface.
   *
   * Read it through `shouldShowSwitchNotice` (packages/lib/src/onboarding/switch-notice.ts).
   */
  switchNoticeDismissedAt: timestamp('switchNoticeDismissedAt', { mode: 'date' }),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).defaultNow().notNull().$onUpdate(() => new Date()),
}, (table) => ({
  personalTier: check('users_personal_subscription_tier', sql`${table.subscriptionTier} IN ('free', 'pro')`),
  // Unique blind-index lookup for email (preserves the email uniqueness
  // guarantee once the raw-email unique constraint is retired post-backfill).
  emailBidxIdx: uniqueIndex('users_email_bidx_idx').on(table.emailBidx),
}));

export const deviceTokens = pgTable('device_tokens', {
  authenticatedAt: timestamp('authenticatedAt', { mode: 'date' }),
  authenticationAssurance: text('authenticationAssurance', { enum: ['single_factor', 'user_verified_passkey'] }),
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),

  // Token storage - hash only (matching sessions table pattern)
  tokenHash: text('tokenHash').unique().notNull(),
  tokenPrefix: text('tokenPrefix').notNull(),
  expiresAt: timestamp('expiresAt', { mode: 'date' }).notNull(),
  lastUsedAt: timestamp('lastUsedAt', { mode: 'date' }),

  // Device identification
  deviceId: text('deviceId').notNull(),
  platform: platformType('platform').notNull(),
  deviceName: text('deviceName'),

  // Token version for invalidation
  tokenVersion: integer('tokenVersion').default(0).notNull(),

  // Security tracking
  userAgent: text('userAgent'),
  ipAddress: text('ipAddress'),
  lastIpAddress: text('lastIpAddress'),
  location: text('location'),

  // Risk scoring
  trustScore: real('trustScore').default(1.0).notNull(),
  suspiciousActivityCount: integer('suspiciousActivityCount').default(0).notNull(),

  // Metadata
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  revokedAt: timestamp('revokedAt', { mode: 'date' }),
  revokedReason: text('revokedReason'),
  replacedByTokenId: text('replacedByTokenId'),
}, (table) => {
  return {
    userIdx: index('device_tokens_user_id_idx').on(table.userId),
    tokenHashIdx: index('device_tokens_token_hash_idx').on(table.tokenHash),
    deviceIdx: index('device_tokens_device_id_idx').on(table.deviceId),
    expiresIdx: index('device_tokens_expires_at_idx').on(table.expiresAt),
    activeDeviceIdx: uniqueIndex('device_tokens_active_device_idx')
      .on(table.userId, table.deviceId, table.platform)
      .where(sql`${table.revokedAt} IS NULL`),
  };
});

export const mcpTokens = pgTable('mcp_tokens', {
  authenticatedAt: timestamp('authenticatedAt', { mode: 'date' }),
  authenticationAssurance: text('authenticationAssurance', { enum: ['single_factor', 'user_verified_passkey'] }),
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),

  // Token storage - hash only (matching sessions table pattern)
  tokenHash: text('tokenHash').unique().notNull(),
  tokenPrefix: text('tokenPrefix').notNull(),

  name: text('name').notNull(),
  // Fail-closed security: if true and driveScopes is empty (all drives deleted), deny all access
  // Default false for backward compatibility with existing tokens
  isScoped: boolean('isScoped').notNull().default(false),
  lastUsed: timestamp('lastUsed', { mode: 'date' }),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  revokedAt: timestamp('revokedAt', { mode: 'date' }),
}, (table) => {
  return {
    userIdx: index('mcp_tokens_user_id_idx').on(table.userId),
    tokenHashIdx: index('mcp_tokens_token_hash_idx').on(table.tokenHash),
  };
});


export const verificationTokens = pgTable('verification_tokens', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),

  // Token storage - hash only (matching sessions table pattern)
  tokenHash: text('tokenHash').unique().notNull(),
  tokenPrefix: text('tokenPrefix').notNull(),

  type: text('type').notNull(), // 'email_verification' | 'magic_link' | 'webauthn_signup'
  expiresAt: timestamp('expiresAt', { mode: 'date' }).notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  usedAt: timestamp('usedAt', { mode: 'date' }),
  // Optional JSON metadata for extended token data (e.g., signup email/name)
  metadata: text('metadata'),
}, (table) => {
  return {
    userIdx: index('verification_tokens_user_id_idx').on(table.userId),
    tokenHashIdx: index('verification_tokens_token_hash_idx').on(table.tokenHash),
    typeIdx: index('verification_tokens_type_idx').on(table.type),
  };
});

// DEPRECATED (#1054): superseded by the unified `sessions` table with
// `type: 'socket'`, minted/validated through opaque-tokens.ts + session-service.ts
// like every other token type. No longer written to. Left in place (rather than
// dropped) so the retention-cleanup job keeps purging any legacy rows and so we
// avoid a table drop in the same PR that changes the write path. Safe to drop in
// a follow-up once confirmed empty in production.
export const socketTokens = pgTable('socket_tokens', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  // SECURITY: Only store hash, never plaintext
  tokenHash: text('tokenHash').unique().notNull(),
  expiresAt: timestamp('expiresAt', { mode: 'date' }).notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    userIdx: index('socket_tokens_user_id_idx').on(table.userId),
    tokenHashIdx: index('socket_tokens_token_hash_idx').on(table.tokenHash),
    expiresAtIdx: index('socket_tokens_expires_at_idx').on(table.expiresAt),
  };
});

import { subscriptions } from './subscriptions';
import { sessions } from './sessions';

export const usersRelations = relations(users, ({ many }) => ({
  deviceTokens: many(deviceTokens),
  mcpTokens: many(mcpTokens),
  verificationTokens: many(verificationTokens),
  socketTokens: many(socketTokens),
  subscriptions: many(subscriptions),
  sessions: many(sessions),
  emailUnsubscribeTokens: many(emailUnsubscribeTokens),
  passkeys: many(passkeys),
}));

export const deviceTokensRelations = relations(deviceTokens, ({ one }) => ({
  user: one(users, {
    fields: [deviceTokens.userId],
    references: [users.id],
  }),
}));


export const verificationTokensRelations = relations(verificationTokens, ({ one }) => ({
  user: one(users, {
    fields: [verificationTokens.userId],
    references: [users.id],
  }),
}));

export const socketTokensRelations = relations(socketTokens, ({ one }) => ({
  user: one(users, {
    fields: [socketTokens.userId],
    references: [users.id],
  }),
}));

// Passkeys for WebAuthn authentication
export const passkeys = pgTable('passkeys', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  credentialId: text('credential_id').notNull().unique(),
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  deviceType: text('device_type'),
  transports: text('transports').array(),
  backedUp: boolean('backed_up').default(false),
  name: text('name'),
  lastUsedAt: timestamp('last_used_at', { mode: 'date' }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  userIdx: index('passkeys_user_id_idx').on(table.userId),
  credentialIdx: index('passkeys_credential_id_idx').on(table.credentialId),
}));

export const passkeysRelations = relations(passkeys, ({ one }) => ({
  user: one(users, {
    fields: [passkeys.userId],
    references: [users.id],
  }),
}));

// Sign in with Apple refresh tokens (App Store Guideline 5.1.1(v), Apple TN3194).
// Kept only so account deletion can revoke the user's Apple authorization via
// /auth/revoke. One row per (user, client): the native app (bundle id) and the
// web flow (Services ID) are distinct Apple clients, and a token can only be
// revoked by the client it was issued to. `refreshToken` is AES-256-GCM
// ciphertext (field-crypto); the plaintext never touches the database.
export const appleSignInTokens = pgTable('apple_sign_in_tokens', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  clientId: text('client_id').notNull(),
  refreshToken: text('refresh_token').notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  userClientIdx: uniqueIndex('apple_sign_in_tokens_user_client_idx').on(table.userId, table.clientId),
}));

export const appleSignInTokensRelations = relations(appleSignInTokens, ({ one }) => ({
  user: one(users, {
    fields: [appleSignInTokens.userId],
    references: [users.id],
  }),
}));

// Email unsubscribe tokens for one-click email unsubscribe links
// Replaces JWT-based tokens for Legacy JWT Deprecation (P5-T5)
export const emailUnsubscribeTokens = pgTable('email_unsubscribe_tokens', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  // SECURITY: Only store hash, never plaintext token
  tokenHash: text('token_hash').unique().notNull(),
  tokenPrefix: text('token_prefix').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  notificationType: text('notification_type').notNull(),
  expiresAt: timestamp('expires_at', { mode: 'date' }).notNull(),
  usedAt: timestamp('used_at', { mode: 'date' }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    tokenHashIdx: index('email_unsubscribe_tokens_token_hash_idx').on(table.tokenHash),
    userIdx: index('email_unsubscribe_tokens_user_id_idx').on(table.userId),
    expiresAtIdx: index('email_unsubscribe_tokens_expires_at_idx').on(table.expiresAt),
  };
});

export const emailUnsubscribeTokensRelations = relations(emailUnsubscribeTokens, ({ one }) => ({
  user: one(users, {
    fields: [emailUnsubscribeTokens.userId],
    references: [users.id],
  }),
}));
