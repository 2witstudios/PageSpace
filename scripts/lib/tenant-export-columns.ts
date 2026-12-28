/**
 * The tenant export's COLUMN REGISTRY — the single source of truth for which
 * columns of which tables a tenant migration bundle carries.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The export builds hand-written `INSERT` statements, so every column it
 * carries has to be named somewhere. That list is a forced copy of the Drizzle
 * schema, and a forced copy drifts: a column added in
 * `packages/db/src/schema/` and not added here is dropped by the export
 * SILENTLY — the bundle imports cleanly and the data is simply gone. That had
 * already happened to eighteen columns across six tables by the time this
 * registry was introduced (users' blind index, the drives' publishing
 * settings, pages' agent/privacy flags, channel threading, the whole
 * conversation⇄session binding, and the unified messages' attribution).
 *
 * So the registry is paired with a drift guard —
 * `scripts/__tests__/tenant-export-columns.test.ts` — which derives the
 * expected column set from the Drizzle table objects at runtime and fails when
 * the two disagree in EITHER direction. A new schema column therefore cannot
 * reach `master` without someone deciding, here, whether the tenant gets it.
 *
 * THE RULE
 * --------
 * For every table in `TABLE_IMPORT_ORDER`, every column of the corresponding
 * Drizzle table must appear in exactly one of:
 *
 *   - `columns`          — carried, emitted in that table's INSERT.
 *   - `deferredColumns`  — carried, but emitted as a trailing UPDATE because
 *                          the column FKs FORWARD to a table inserted later.
 *   - `excluded`         — deliberately NOT carried, with a stated reason.
 *
 * `excluded` is an allowlist on purpose: dropping a column from a tenant
 * migration must be a decision someone wrote down, never an omission nobody
 * noticed.
 *
 * SCOPE NOTE: `TENANT_EXPORT_COLUMNS` guards the COLUMNS of the tables the
 * export carries. Which TABLES are carried is `TABLE_IMPORT_ORDER`, and
 * widening that is a separate, deliberate act — but "deliberate" used to mean
 * "nobody wrote anything down", which is how `agent_workspace_shells` came to
 * be dropped from tenant bundles while the GDPR export carried it. So the
 * second registry below, `TENANT_EXPORT_EXCLUDED_TABLES`, does for tables what
 * `excluded` does for columns, over the one region where an omission is a data
 * loss rather than a non-decision: the agent-session FK closure.
 */
import type { ExportTableName } from './migration-types';

export interface TableColumnSpec {
  /** Columns emitted inline in this table's `INSERT`. */
  columns: readonly string[];
  /**
   * Columns that are carried but CANNOT be emitted in the INSERT because they
   * reference a table that is inserted later (a forward FK). They are emitted
   * as a trailing `UPDATE ... WHERE id = ...` once the referenced table has
   * landed. Keyed off the table's `id`, so only single-PK tables can use this.
   */
  deferredColumns?: readonly string[];
  /**
   * Columns deliberately left out of the bundle: column name → the reason.
   * Every entry is a decision; the drift guard requires a non-empty reason.
   */
  excluded?: Readonly<Record<string, string>>;
}

/**
 * Sprite identity and per-sandbox accounting on `agent_workspaces`. All of it
 * describes a VM in the SOURCE instance's fleet, which the tenant has no
 * access to and must never believe it owns. Left unset, the migrated session
 * row reads as "never provisioned" (`sandboxId IS NULL`), so the tenant lazily
 * provisions its own Sprite on first use — exactly the state a fresh session
 * is born in — and the orphan reconciler's live-sprite predicate
 * (`sandboxId IS NOT NULL AND spriteTornDownAt IS NULL`) never selects it.
 */
const AGENT_WORKSPACE_SPRITE_EXCLUSIONS: Record<string, string> = {
  spriteKey: 'Sprite provisioning key in the SOURCE fleet — meaningless to the tenant, which derives its own.',
  sandboxId: 'Names a Sprite in the SOURCE fleet; carrying it would point the tenant at a VM it does not own.',
  spriteInstanceId: 'Identity of a SOURCE-fleet Sprite instance — every teardown CAS keys on it, so a stale value is actively dangerous.',
  egressPolicyToken: 'Proof of an egress lockdown confirmed for a SOURCE-fleet VM; unprovable and unusable in the tenant.',
  teardownRequestedAt: 'Teardown intent against a SOURCE-fleet Sprite that the tenant will never see.',
  spriteTornDownAt: 'Records the death of a SOURCE-fleet Sprite; with no `sandboxId` carried there is nothing for it to describe.',
  storageLastBilledAt: 'Billing watermark for the SOURCE instance. Defaults to now() in the tenant so the first reconcile bills forward, never retroactively.',
  storageMeasuredBytes: 'Measurement of a SOURCE-fleet filesystem that does not exist in the tenant; NULL correctly means "never measured".',
  storageMeasuredAt: 'Timestamp of that same SOURCE-fleet measurement.',
};

export const TENANT_EXPORT_COLUMNS: Readonly<Record<ExportTableName, TableColumnSpec>> = {
  users: {
    columns: [
      'id', 'name', 'email', 'emailBidx', 'emailVerified', 'image',
      'googleId', 'appleId', 'provider', 'tokenVersion', 'role',
      'adminRoleVersion', 'currentAiProvider', 'currentAiModel',
      'imageGenerationModel', 'storageUsedBytes', 'activeUploads',
      'lastStorageCalculated',
      'stripeCustomerId', 'subscriptionTier', 'tosAcceptedAt',
      'failedLoginAttempts', 'lockedUntil', 'suspendedAt', 'suspendedReason',
      'timezone', 'timezoneSource', 'createdAt', 'updatedAt', 'starterSkillsInstalledAt',
      'onboardingCompletedAt', 'onboardingConversationId', 'switchNoticeDismissedAt', 'accountType',
    ],
    // `accountType` MUST travel: a tenant arriving with it defaulted would turn
    // every agent into a `human` — eligible for the starter grant and for
    // claiming other agents (ADR 0008 Decisions 1, 9).
    //
    // `onboardingCompletedAt` MUST travel for the same reason: a tenant arriving
    // with it cleared would show the first-run walkthrough to every migrated
    // user on their next login, as if the whole workspace were brand new.
    //
    // `onboardingConversationId` travels with it, so someone part-way through their
    // first conversation returns to it. Conversations keep their ids in the bundle; an
    // id whose conversation stayed behind reads as "not started" (onboarding-state.ts).
    //
    // `switchNoticeDismissedAt` MUST travel too: a tenant arriving with it cleared
    // would show the one-time "new PageSpace" card (IMX-1.8) again to everyone
    // who already dismissed it.
    //
    // `starterSkillsInstalledAt` is the starter-skill install stamp (PR #2359).
    // It MUST travel: the skills themselves are ordinary pages and personal
    // `commands` rows, which the bundle already carries, so a tenant arriving
    // with the stamp cleared would have Home provisioning seed a second copy of
    // every starter skill on top of the user's own edited ones.
    //
    // NOTE: `suspendedAt`/`suspendedReason` are carried but ZEROED by the
    // exporter — they may hold the migration's own read-only lock. That is a
    // value transform, not an exclusion: the columns still travel.
  },

  user_profiles: {
    columns: [
      'userId', 'username', 'displayName', 'bio', 'avatarUrl', 'isPublic',
      'createdAt', 'updatedAt',
    ],
  },

  drives: {
    columns: [
      'id', 'name', 'slug', 'ownerId', 'kind', 'orgId', 'orgVisibility', 'isTrashed', 'trashedAt',
      'createdAt', 'updatedAt', 'drivePrompt', 'publishSubdomain',
      'publish_default_og_image_url', 'publish_favicon_url', 'avatarUrl', 'color',
    ],
    // `orgId` travels (Spec X-3): `organizations` is inserted before `drives`,
    // so an org drive arrives as an org drive rather than a personal one.
    //
    // `publishSubdomain` travels, but the exporter empties it for a Home drive: Homes share one family of names, so
    // the tenant may have given the same one already, and a Home gets one there when it needs it.
    /**
     * Both point at `pages`, which is inserted AFTER `drives` (pages.driveId
     * points back the other way, so the two tables are mutually referential
     * and no insert order satisfies both). Emitted as an UPDATE once the
     * pages have landed.
     */
    deferredColumns: ['homePageId', 'not_found_page_id'],
  },

  imago_drive_access: {
    columns: ['userId', 'driveId', 'enabled', 'createdAt', 'updatedAt'],
  },

  drive_roles: {
    columns: [
      'id', 'driveId', 'name', 'description', 'color', 'isDefault',
      'permissions', 'drive_wide_permissions', 'position', 'createdAt', 'updatedAt',
    ],
  },

  drive_members: {
    columns: [
      'id', 'driveId', 'userId', 'role', 'customRoleId', 'source', 'invitedBy',
      'invitedAt', 'acceptedAt', 'lastAccessedAt',
    ],
    excluded: {
      suspendedByPolicy:
        "DEPRECATED and unused: milestone 1 marked guest rows here, but guests are now PARKED in org_guest_holds (a marker cannot remove page access). A parked guest is not in drive_members at all, so a guest the org suspended does not travel and does not gain access by moving. See docs/security/org-policy-suspension.md.",
    },
  },

  pages: {
    columns: [
      'id', 'title', 'type', 'content', 'contentMode', 'isPaginated',
      'position', 'isTrashed', 'aiProvider', 'aiModel', 'systemPrompt',
      'enabledTools', 'enabledSkills', 'pinnedSkills', 'includeDrivePrompt', 'agentDefinition',
      'visibleToGlobalAssistant', 'includePageTree', 'pageTreeScope',
      'toolExposureMode', 'sandboxEnabled', 'userScopedAccess', 'dreamEnabled', 'orbColor', 'siteMode', 'description',
      'fileSize', 'mimeType', 'originalFileName', 'filePath', 'fileMetadata',
      'processingStatus', 'processingError', 'processedAt', 'extractionMethod',
      'extractionMetadata', 'contentHash', 'excludeFromSearch', 'isPrivate',
      'createdBy', 'createdAt', 'updatedAt', 'trashedAt', 'revision', 'contentRevision', 'stateHash',
      'driveId', 'parentId', 'originalParentId',
    ],
    excluded: {
      defaultEnvId:
        'Names a `drive_envs` row — the same PERSISTENT per-drive machine `agent_workspaces.envId` points at (see that exclusion, above) — and the bundle does not carry that table, so a carried value would reference a row the tenant has no INSERT for. Nullable; NULL is "no default" (ephemeral spawns), which is also the state a page with a dangling default correctly lands in on a substrate that holds no boxes. Same non-permanent status as the `agent_workspaces.envId` exclusion: revisit both together once `drive_envs` ships a writer.',
    },
  },

  // Carried only for an Imago page the bundle carries (./imago-page-selection.ts).
  // `toolsVersion` travels: it is what keeps a tool the owner removed from being
  // added to the page again.
  user_builtin_agents: {
    columns: ['id', 'userId', 'key', 'pageId', 'toolsVersion', 'createdAt', 'updatedAt'],
  },

  // The drive-scoped tag VOCABULARY (reclaimed from the never-written 0000
  // table). `normalizedKey` is carried rather than recomputed on import: it is
  // what `UNIQUE (driveId, normalizedKey)` is taken on, and recomputing it in
  // the importer would put a second implementation of `tagKey()` in the tenant
  // pipeline, free to disagree with the one that wrote the rows.
  tags: {
    columns: [
      'id', 'driveId', 'name', 'normalizedKey', 'color', 'description',
      'createdBy', 'createdAt', 'updatedAt',
    ],
  },

  // The tag ASSIGNMENTS. `pageId` is notNull on every row regardless of target
  // kind, so the exporter's page filter reaches all five kinds uniformly.
  content_tags: {
    columns: [
      'id', 'tagId', 'pageId', 'targetKind', 'anchor', 'anchorStatus',
      'channelMessageId', 'aiMessageId', 'source', 'confidence',
      'createdBy', 'createdAt', 'updatedAt',
    ],
  },

  channel_messages: {
    columns: [
      'id', 'content', 'createdAt', 'pageId', 'userId', 'fileId',
      'attachmentMeta', 'isActive', 'editedAt', 'aiMeta',
      'parentId', 'replyCount', 'lastReplyAt', 'mirroredFromId', 'quotedMessageId',
    ],
    // The three self-references (`parentId`, `mirroredFromId`,
    // `quotedMessageId`) resolve inside the table's own multi-row INSERT —
    // Postgres queues RI checks as AFTER-ROW triggers that fire once the
    // statement completes, so order within the VALUES list is irrelevant.
    // Refs that leave the exported set are nulled by the exporter.
  },

  channel_message_reactions: {
    columns: ['id', 'messageId', 'userId', 'emoji', 'createdAt'],
  },

  channel_read_status: { columns: ['userId', 'channelId', 'lastReadAt'] },

  // The pane grid used to ride along in this table's `workspaceState` jsonb,
  // then in four `agent_workspace_pane_*` / `_layout_*` tables. All of it is
  // gone: a workspace's tree is `agent_workspace_nodes`, and that table is
  // where BOTH its arrangement and its MEMBERSHIP now live. It travels — see
  // its own spec below, and the note above `TENANT_EXPORT_EXCLUDED_TABLES`.
  agent_workspaces: {
    columns: [
      'id', 'driveId', 'ownerId', 'name',
      'lastActiveAt', 'endedAt', 'createdAt', 'updatedAt',
    ],
    excluded: {
      ...AGENT_WORKSPACE_SPRITE_EXCLUSIONS,
      envId:
        'Names a `drive_envs` row — a PERSISTENT per-drive machine — and the bundle does not carry that table, so a carried value would reference a row the tenant has no INSERT for. The column is nullable and NULL is the ephemeral-session default, which is also the state a box-bound session correctly lands in on a substrate that holds no boxes: it keeps its history and provisions its own Sprite on next use. NOT a permanent decision — `drive_envs` ships dark and empty in this release (epic "Deliberate Per-Drive Environments", Phase 1), and the phase that gives boxes a writer is the one that must decide whether they travel, at which point this entry becomes a carried column and a table spec instead of an exclusion. Note the table is outside the FK closure the paired guard derives (it references `drives`, not `agent_workspaces`), so nothing else will raise the question — it is recorded here deliberately.',
    },
  },

  /**
   * A session's TERMINALS. Everything here is either the user's own naming of
   * their workspace (`name`, `command`, `agentType`) or their own output:
   * `coldTail` is the scrollback tail of the shell's last dead incarnation,
   * with `coldTailHasOutput` carried alongside it because an empty tail is
   * ambiguous on its own (a burst larger than the ring buffer also leaves it
   * empty, and "the shell was screaming" must not migrate as "the shell was
   * silent").
   *
   * No Sprite/storage accounting lives on this table — unlike its parent it
   * has exactly one source-fleet reference, `spriteExecId`, excluded below on
   * the same grounds as `AGENT_WORKSPACE_SPRITE_EXCLUSIONS`.
   */
  agent_workspace_shells: {
    columns: [
      'id', 'workspaceId', 'ownerId', 'name', 'agentType', 'command',
      'coldTail', 'coldTailAt', 'coldTailHasOutput', 'openedBy', 'createdAt', 'updatedAt',
    ],
    excluded: {
      spriteExecId:
        'Names an exec session on a SOURCE-fleet Sprite. The parent session migrates with `sandboxId` NULL (never provisioned), so a carried exec id would address a PTY inside a VM the tenant does not own; NULL correctly means "not attached", which is what the reattach path already expects of a cold shell.',
    },
  },

  /**
   * A session's TREE — and, since this epic merged the two structures, its
   * MEMBERSHIP: a thread is in a workspace exactly when a chat-bound node names
   * it. Every column is carried; there is nothing here that describes the
   * SOURCE instance, which is what the exclusions on the two tables above are
   * about.
   *
   * `targetId` is polymorphic with NO foreign key, so the exporter's referential
   * rules cannot see what it names — a node whose conversation, shell or page
   * is outside the bundle is UNBOUND on the way out (both `targetKind` and
   * `targetId` set to NULL, never one of them), which is the same treatment
   * `conversations.agentPageId`/`planPageId` get and lands on a state the model
   * spells natively: an unbound pane rendering the picker. The whole rule, and
   * why unbinding rather than pruning, is in `tenant-export.ts`.
   */
  agent_workspace_nodes: {
    columns: [
      'id', 'rootId', 'parentId', 'position', 'nodeType', 'axis', 'fraction',
      'targetKind', 'targetId', 'createdAt', 'updatedAt',
    ],
  },

  conversations: {
    columns: [
      'id', 'userId', 'title', 'type', 'contextId', 'agentPageId',
      'rev', 'planPageId', 'lastMessageAt',
      'createdAt', 'updatedAt', 'isActive', 'isShared',
      // The wallet chosen for this thread (SPEND-3). No FK, so the exporter
      // nulls it when the wallet stays behind: NULL is "nothing chosen" and
      // preselects from the defaults, where a stale id would fail every call.
      'chosenWalletId',
    ],
    // `planPageId` travels, but like `agentPageId` it is nulled by the exporter
    // when the plan page is outside the bundle (tenant-export.ts) — a binding
    // may point into a drive the migration does not carry.
    //
    // NO membership exclusion any more. `workspaceId` / `closedInWorkspaceAt`
    // were pinned here while they still existed; migration 0256 dropped them,
    // and membership travels as a chat-bound node in `agent_workspace_nodes`,
    // which IS carried. There is no second answer left to exclude.
  },

  // Travels with its chat: `movedAt` is what tells memory and dreams which of the
  // chat's messages are new. The exporter nulls `previousChosenWalletId` when that
  // wallet stays behind, as it does `conversations.chosenWalletId`.
  conversation_moves: {
    columns: [
      'conversationId', 'userId', 'targetPageId', 'previousContextId', 'previousIsShared',
      'previousChosenWalletId', 'runId', 'movedAt',
    ],
    excluded: {
      previousSummary: 'Says which stored summary the chat had. Summaries stay behind (`conversation_compactions`, below), so in the tenant the default, `none`, is the true answer.',
      wakeupIds: 'Names `agent_wakeups` rows, which the bundle does not carry; empty, the default, is the true answer in the tenant.',
      deliveryIds: 'Names `agent_message_deliveries` rows, which the bundle does not carry; empty, the default, is the true answer in the tenant.',
    },
  },

  messages: {
    columns: [
      'id', 'conversationId', 'userId', 'role', 'messageType', 'content',
      'toolCalls', 'toolResults', 'createdAt', 'isActive', 'editedAt', 'status',
      'sourceAgentId',
      // Carried, not excluded: `source` is how a turn is known to have been
      // spoken rather than typed, and the thread renders a microphone from it.
      // A tenant that migrated without it would keep every word and silently
      // lose the account of how they were said — the same "thread that changes
      // its account of itself" this column exists to prevent.
      'source',
    ],
  },

  files: {
    columns: [
      'id', 'driveId', 'sizeBytes', 'mimeType', 'storagePath',
      'checksumVersion', 'createdAt', 'updatedAt', 'createdBy',
      'lastAccessedAt',
    ],
  },

  file_pages: {
    columns: ['fileId', 'pageId', 'linkedBy', 'linkedAt', 'linkSource'],
  },

  page_permissions: {
    columns: [
      'id', 'pageId', 'userId', 'canView', 'canEdit', 'canShare',
      'canDelete', 'grantedBy', 'grantedAt', 'expiresAt', 'note',
    ],
  },

  mentions: {
    columns: ['id', 'createdAt', 'sourcePageId', 'targetPageId'],
  },

  user_mentions: {
    columns: ['id', 'createdAt', 'sourcePageId', 'targetUserId', 'mentionedByUserId'],
  },

  favorites: {
    columns: ['id', 'userId', 'itemType', 'pageId', 'driveId', 'position', 'createdAt'],
    excluded: {
      dmConversationId: 'Direct messages are not part of the bundle, so a favorited DM (itemType dm) stays behind with its conversation; every exported favorite has this null.',
    },
  },

  // ── Organizations & Wallets (Spec X-3) ───────────────────────────────────
  // Which ROWS travel is scripts/lib/org-wallet-selection.ts (a migrating org
  // moves whole; a referenced one moves without its money). Every column of a
  // carried row travels: the Stripe ids are references, not credentials, the
  // same as `users.stripeCustomerId` above; token and email columns hold only
  // hashes (`tokenHash`, `emailTokenHash`, the keyed `emailHash`), and
  // `dnsToken` is the public value published in the org's own DNS.
  organizations: {
    columns: [
      'id', 'name', 'slug', 'avatarUrl', 'ownerId', 'policies',
      'stripeCustomerId', 'stripeSubscriptionId', 'seatAutoAdd', 'createdAt', 'updatedAt',
    ],
  },

  org_members: {
    columns: ['id', 'orgId', 'userId', 'role', 'invitedBy', 'joinedAt'],
  },

  org_invitations: {
    columns: [
      'id', 'orgId', 'email', 'role', 'tokenHash', 'invitedBy', 'expiresAt',
      'acceptedAt', 'createdAt',
    ],
  },

  org_subscriptions: {
    columns: [
      'id', 'orgId', 'stripeSubscriptionId', 'stripeBasePriceId', 'stripeBaseItemId',
      'stripeSeatPriceId', 'stripeSeatItemId', 'extraSeatQuantity', 'seatRevision',
      'status', 'gifted', 'giftedExtraSeats', 'giftRevision', 'collectionMethod', 'currentPeriodStart', 'currentPeriodEnd',
      'cancelAtPeriodEnd', 'seatsReconciledThrough',
      'stripeStorageItemId', 'storageBlocks', 'storageGraceBlocks', 'storageGraceUntil', 'storageRevision',
      'createdAt', 'updatedAt',
    ],
  },

  org_subscription_funding: {
    columns: [
      'id', 'orgId', 'stripeSubscriptionId', 'stripeInvoiceId', 'basis', 'paidCents', 'verifiedAt',
    ],
  },

  org_domains: {
    columns: [
      'id', 'orgId', 'domain', 'dnsToken', 'emailTokenHash', 'emailTokenExpiresAt',
      'emailSentTo', 'verifiedAt', 'verifiedMethod', 'createdBy', 'createdAt',
    ],
  },

  org_member_departures: {
    columns: ['id', 'orgId', 'userId', 'reason', 'departedAt'],
  },

  // Keyed under the deployment's blind-index key, the same key `users.emailBidx`
  // (carried above) needs the tenant to share, so a suppression keeps matching.
  org_departure_suppressions: {
    columns: ['id', 'orgId', 'emailHash', 'createdAt'],
  },

  org_guest_holds: {
    columns: [
      'id', 'orgId', 'driveId', 'userId', 'email', 'state', 'origin', 'request',
      'parked', 'requestedBy', 'createdAt',
    ],
  },

  drive_join_requests: {
    columns: ['id', 'driveId', 'userId', 'status', 'message', 'requestedAt', 'decidedAt', 'decidedBy'],
  },

  wallets: {
    columns: [
      'id', 'ownerType', 'userId', 'orgId', 'subjectType', 'subjectId', 'parentWalletId',
      'monthlyRemainingCents', 'monthlyAllowanceCents', 'spentCents', 'topupRemainingCents',
      'debtCents', 'pendingMillicents', 'monthlyPeriodStart', 'monthlyPeriodEnd', 'status',
      'donationsEnabled', 'guestSpendEnabled', 'fallbackRule', 'defaultSpendSource', 'alwaysOwnCredits',
      'overshootChoice', 'createdAt', 'updatedAt',
    ],
  },

  wallet_funding_legs: {
    columns: [
      'id', 'walletId', 'funderKind', 'funderUserId', 'funderOrgId', 'originalCents',
      'remainingCents', 'includedCents', 'nonRefundable', 'sourceRef', 'createdAt',
    ],
  },

  wallet_consumer_caps: {
    columns: ['walletId', 'consumerKey', 'dailyCapCents', 'monthlyCapCents', 'createdAt', 'updatedAt'],
  },

  // The two notice tables are once-per-period throttles. They travel so a
  // migrated wallet's funder is not told about the same debt or cap twice.
  wallet_debt_notices: {
    columns: ['walletId', 'lastNotifiedAt'],
  },

  wallet_cap_alerts: {
    columns: ['walletId', 'consumerKey', 'capWindow', 'periodStart', 'threshold', 'sentAt'],
  },

  drive_spend_overrides: {
    columns: ['userId', 'driveId', 'createdAt'],
  },

  automation_skip_notices: {
    columns: ['driveId', 'lastNotifiedAt'],
  },
};

/**
 * TABLES in the agent-session FK closure, or hanging directly off an org or a
 * wallet, that the bundle deliberately does NOT carry — the table-level twin of
 * a column `excluded` entry.
 *
 * The paired guard (`scripts/__tests__/tenant-export-columns.test.ts`) derives
 * the closure from the Drizzle schema at runtime: every table reachable by
 * foreign key from `agent_workspaces` or `conversations` must be either in
 * `TABLE_IMPORT_ORDER` or keyed here with a reason. A new child table of a
 * session or a thread therefore cannot reach `master` without someone deciding
 * whether a migrating user takes it with them.
 *
 * WHY THIS CLOSURE AND NOT THE WHOLE SCHEMA. A table-level decision is only
 * meaningful where the bundle already carries the parent: those are the rows
 * whose absence is silent DATA LOSS for a user who did migrate, rather than a
 * feature the bundle was never scoped to. That is exactly the region this
 * epic's own tables live in, and it is the region where the loss had already
 * happened — `agent_workspace_shells` was carried by the GDPR export and
 * dropped by the tenant one. (`packages/lib/src/compliance/export/gdpr-export-coverage.ts`
 * is the whole-schema analogue for Art 15; the two answer different questions
 * and are allowed to differ — see `ai_stream_sessions` below.)
 *
 * THE TEST THIS REGION IS ALLOWED TO APPLY, stated once so the next decision
 * does not have to be re-derived from the two entries below. A table in the
 * closure is EXCLUDED only when its rows describe the SOURCE INSTANCE rather
 * than the user: a Sprite in a fleet the tenant has no access to, a stream a
 * worker in another deployment is midway through, a counter issued by another
 * database. Everything else — anything a user would notice the absence of on
 * the morning after their migration — travels. `agent_workspace_nodes` is the
 * clearest case of the second kind and is carried for exactly that reason; it
 * spent one release UNDECIDED here, and the cost of that was not theoretical:
 * `conversations.workspaceId` carried membership until `0256` dropped it, so
 * the same non-decision that used to cost a user their pane WIDTHS came to cost
 * them every thread's membership instead, silently, with the bundle still
 * importing cleanly.
 */
export const TENANT_EXPORT_EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  /**
   * An agent's own login (ADR 0008). `users.accountType` IS carried, and that is
   * what makes these safe to leave: `tenant-export.ts` refuses any scope that
   * contains an agent user, so a bundle can never hold an agent whose identity
   * row did not travel. Carrying the secret/claim hashes is founder decision D-32.
   */
  agent_identities: 'agent credentials do not cross deployments; export refuses agent users — D-32',
  agent_claims: 'agent credentials do not cross deployments; export refuses agent users — D-32',
  agent_signup_challenges: 'agent credentials do not cross deployments; export refuses agent users — D-32',

  /**
   * Agent wakeups and watches (epic Agent Sleep, SLP-1). The Art 15 export DOES carry them
   * (`agent-wakeups.json`) — the same "about you" vs "reconstitute an instance" asymmetry as
   * `ai_stream_sessions` below.
   */
  agent_wakeups:
    'Short-lived SCHEDULING STATE of the source instance (at most 90 days ahead): `firing` claims, `claimedAt`, the per-fire `deliveryMessageId` idempotency key and the watch buffers (`pendingChanges` / `inflightChanges`) all describe the source cron, not durable content. Carried, a row would fire in the target at a time the source may already have delivered — a duplicate turn — or resume a half-delivered claim no worker there owns. The turns it already delivered travel with `messages`; the owner sees and can re-create anything pending in agent settings → Scheduled.',

  /**
   * Agent dreams (epic Agent Sleep, SLP-3). The Art 15 export DOES carry them (`agent-dreams.json`), the same
   * asymmetry as `agent_wakeups` above.
   */
  agent_dreams:
    'Run history of the SOURCE instance\'s nightly dreams: status, timings, usage and the follow-ups whose check-ins are `agent_wakeups` rows (themselves excluded above). What a dream produced travels as content: its `Dreams/<date>` journal and its Agent Memory rewrite are `pages`, and the check-in conversation is `conversations`/`messages`. Carried, a `running` row would hold the agent\'s dream claim in the target with no run behind it. Its `orgIds` provenance does not travel either, exactly as `user_personalization.memoryOrgIds` (the personalization memory\'s provenance) is not in the bundle today; the target re-establishes provenance on the next dream.',

  /**
   * The Art 15 export DOES carry this table (`stream-state.json`), and that is
   * not an inconsistency: "every byte about you that exists" and "the state a
   * working instance should be reconstituted from" are different questions.
   */
  ai_stream_sessions:
    'A per-instance STREAMING CHECKPOINT, not a durable record: `parts` is the debounced replay buffer a reconnecting client resumes from, and a completed turn is committed to `messages`, which the bundle carries. Every other column names SOURCE-instance runtime — `stream_id` (the in-process abort-registry key, UNIQUE-indexed, so a carried duplicate also collides), `browser_session_id`, `last_heartbeat_at`, `abort_requested_at`, `raw_parts_count` (a replay cursor with no live multicast to count against). Carrying a `status = streaming` row would manufacture a phantom live stream in the tenant that no worker will ever finish and no abort can reach.',

  /**
   * Excluded for the same reason as `ai_stream_sessions`, and it has to be: it is
   * the successor to that table's `parts` column, so a decision that differed
   * would carry the same content the row above is excluded for refusing.
   *
   * The Art 15 export DOES carry this one too
   * (`packages/lib/src/compliance/export/gdpr-export-coverage.ts`), the same
   * deliberate asymmetry the note above `ai_stream_sessions` describes — "every
   * byte about you that exists" and "the state a working instance should be
   * reconstituted from" are different questions.
   */
  ai_stream_frames:
    'The append-only FRAME LOG of a generation in flight — the durable form of `ai_stream_sessions.parts`, and excluded for the identical reason. Its rows exist only between a stream starting and its assistant message being committed, at which point they are deleted; a completed turn lives in `messages`, which the bundle carries. So a row present at export time is by definition a turn the SOURCE instance was midway through, and no worker in the tenant will ever finish it. Its `message_id` also references an assistant placeholder that the exporting instance wrote best-effort, so carried frames can arrive naming a message the bundle has no row for.',

  conversation_compactions:
    'DERIVED content: the running summary a long chat is shortened to for the model. The chat it is made from travels whole in `messages`, and a chat without a row here is simply read in full and summarised again when it next grows too long, so nobody misses it after a migration. The row also points at the last message it covers and names the model that wrote it, both facts about the source instance\'s last run.',

  /*
   * The four `agent_workspace_pane_*` / `_layout_*` tables used to be excluded
   * here, on the grounds that ARRANGEMENT was not worth the bundle weight.
   * Migration 0256 dropped all four, so there is nothing left to exclude. Why
   * their successor `agent_workspace_nodes` is CARRIED instead is in the note
   * above this object — arrangement and membership became one table, and
   * membership always travelled.
   */

  /**
   * The rev's own table, deliberately left behind — the ONE thing in the node
   * model that is about the DATABASE rather than about the user.
   *
   * `rev` is a per-workspace monotonic mutation counter minted by
   * `INSERT … ON CONFLICT ("rootId") DO UPDATE SET rev = rev + 1` in the
   * transaction that writes the nodes, and it is meaningful only against the
   * instance that issued it: a client holds it as `baseRev` and every write is
   * refused unless the server's rev still matches. Carrying a foreign counter
   * would have a tenant's first write compare a `baseRev` against a number
   * another database counted, which is not a bigger or smaller number so much
   * as a number about something else.
   *
   * Absent, the read is already correct rather than merely tolerable, and by
   * construction: `readWorkspaceNodeSnapshots` FULL OUTER JOINs the two tables
   * and `COALESCE(r."rev", 0)`s exactly so that a workspace with node rows and
   * no rev row reads as `{rev: 0, nodes: […]}` — the tree present, the counter
   * fresh — instead of reading as empty. That shape exists because the backfill
   * produces it; an import is simply its second producer. The tenant's first
   * write then mints rev 1, which is the state a workspace is born in.
   */
  agent_workspace_node_revs:
    'A per-WORKSPACE monotonic mutation counter (`rev`), issued by the SOURCE database and meaningful only against it: clients hold it as `baseRev` for optimistic concurrency, so a carried value would have the tenant compare a client\'s base against a number another database counted. Its absence is a state the read path already handles exactly — `readWorkspaceNodeSnapshots` FULL OUTER JOINs and `COALESCE(rev, 0)`s so a workspace with nodes and no rev row reads as its tree at rev 0 — and the tenant\'s first write mints rev 1, which is where a fresh workspace starts.',

  /**
   * The three published-app hosting tables are the clearest case yet of the rule
   * stated above this object: their rows describe the SOURCE INSTANCE'S FLY
   * ACCOUNT, not the user.
   *
   * A `published_apps` row is a pointer to infrastructure — `flyAppName`,
   * `machineId`, `networkName`, `imageDigest` — that exists inside one Fly
   * organization, reachable only with that org's token. Carried into a tenant, a
   * row names an app the tenant's credentials get 403 on and its reaper can never
   * stop, while the SOURCE keeps billing for the real one. Worse, the tenant's own
   * teardown would then enqueue a reclaim for an app it does not own.
   *
   * This is not the "arrangement vs membership" trap the note above warns about:
   * nothing a user would notice is being left behind. The user's CONTENT — the
   * pages, and the environment the row keys on via `envId` — travels normally;
   * what does not travel is the hosting deployment, which the tenant re-publishes
   * from that same env to create a real app on its own infrastructure.
   */
  published_apps:
    'A pointer to a Fly app inside the SOURCE deployment\'s Fly ORGANIZATION: `flyAppName`, `machineId`, `networkName` and `imageDigest` all name resources reachable only with that org\'s token. Carried into a tenant, the row describes an app the tenant cannot start, stop, reach or destroy (403 on every call), while the source instance keeps billing for the real one — and the tenant\'s own teardown would enqueue a reclaim against another organization\'s app. The environment it points at (`envId`) travels normally; only the hosting deployment is left behind, and re-publishing that env in the tenant creates a real app on its own infrastructure.',

  app_deploy_token_mints:
    'The audit trail of Fly deploy tokens minted for apps in the SOURCE deployment\'s Fly organization, and meaningless without them: every row points at a `published_apps` row the bundle deliberately does not carry, and at a credential scoped to an app the tenant has no access to. Fly returns no token id, so these rows exist purely so the SOURCE can answer "what did we mint and when" — a question about the source\'s own security posture, not about the user. Carrying them would import an audit history for credentials that were never issued in the destination.',

  app_hosting_reclaims:
    'The FK-FREE teardown OUTBOX: each row is an instruction to DESTROY a Fly app in the SOURCE deployment\'s organization, held until the kill is confirmed. It is the one table in the schema where carrying a row is actively dangerous rather than merely useless — an imported reclaim would have the tenant\'s drain cron repeatedly attempt to destroy an app belonging to another organization, and a row that can never be confirmed dead is never removed, so the outbox would accumulate permanently stuck entries that look exactly like the billing anomaly it exists to alert on.',

  published_app_subscriptions:
    'Dedicated (always-on) hosting for a `published_apps` row the bundle deliberately does not carry, billed as a Stripe subscription item on the SOURCE instance\'s Stripe account (a person\'s card, or an organization\'s since D-OW-64). The tenant bills hosting on its own path (the control plane), and the app itself is re-published there; a carried row would name a subscription the tenant cannot see or cancel.',

  /**
   * The wallet tables' two FK children that stay behind (Spec X-3). The wallet
   * ROW travels with its balance, allocation, spent and debt, which is what the
   * tenant spends from; these two are the SOURCE instance's books about it.
   */
  credit_ledger:
    'The SOURCE instance\'s money journal: every grant, purchase, usage charge and correction, keyed to Stripe invoices (`stripeRef`, UNIQUE) and to `ai_usage_logs` rows the bundle does not carry. The balance it produced travels on the `wallets` row itself (monthly, top-up, spent, debt), so nothing the tenant spends from is lost. A `pending` row is a charge the source\'s settle cron has not yet applied to that balance; carried, the tenant\'s cron would apply it too and the user would pay for one call in two deployments. Its rows also name every consumer of an org pool, most of whom are not migrating (`userId` is NOT NULL), so it could only travel partially, and a partial ledger reads as wrong totals. Tenant billing runs through the control plane, not this journal.',

  credit_holds:
    'IN-FLIGHT reservations against a wallet (minutes long, swept on `expiresAt`), each for an AI call a SOURCE-instance worker is midway through. Same class as `ai_stream_sessions`: carried, a hold would block the tenant\'s gate on spend that no tenant worker will ever settle or release.',

  machine_activity:
    'The working record of machine time still to be charged, in the SOURCE instance: `machine` names a Sprite the tenant does not own and `holdId` a reservation the bundle does not carry. Carried, the tenant\'s settle job would charge time the source already charges. The finished charges are the source\'s books, like `credit_ledger`.',

  dev_preview_services:
    'The dev-preview RELAY state of a Sprite INSTANCE in the SOURCE fleet: `spriteInstanceId` (NOT NULL, UNIQUE) and `sandboxId` name a VM the tenant does not own, `targetPort` and `relayServiceName` describe a process inside it, and the row is keyed to that instance BY DESIGN so that a re-provisioned VM inherits nothing from it. The tenant\'s migrated session arrives with `sandboxId` NULL (never provisioned — see `AGENT_WORKSPACE_SPRITE_EXCLUSIONS`), so a carried row would be stale on arrival by the table\'s own fail-closed rule (its instance can never match a sprite the tenant provisions) and could only ever read as "this preview needs re-creating". Nothing in it is authored by the user: the dev server they ran is in their session and env, which travel; the relay is our plumbing. Left behind, exactly like the Sprite pointers it hangs off.',
};

/** The columns emitted inline in `table`'s INSERT. */
export function exportColumns(table: ExportTableName): readonly string[] {
  return TENANT_EXPORT_COLUMNS[table].columns;
}

/** The columns of `table` emitted as a trailing UPDATE (forward FKs). */
export function deferredColumns(table: ExportTableName): readonly string[] {
  return TENANT_EXPORT_COLUMNS[table].deferredColumns ?? [];
}

/** Every column of `table` the bundle carries, however it is emitted. */
export function carriedColumns(table: ExportTableName): readonly string[] {
  return [...exportColumns(table), ...deferredColumns(table)];
}
