/**
 * The Art 15 export's TABLE REGISTRY — one recorded decision per table in the
 * schema: does the subject access export carry it, or not, and why.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `gdpr-export.ts` is a hand-written list of collectors. Nothing connected that
 * list to the schema, so a table added to `packages/db/src/schema/` simply
 * never appeared in anybody's export, and the omission was invisible: the ZIP
 * still built, the route test still passed, and the data was silently absent
 * from every subject access request.
 *
 * That is not hypothetical. The epic "Agent-Session Single Source of Truth"
 * moved a large amount of user work into `agent_workspaces`,
 * `agent_workspace_shells` and `ai_stream_sessions`, and no collector followed
 * it — so the export answered LESS after the epic than before it, in a product
 * where the workspace and its shells ARE the work. Erasure, meanwhile, already
 * reached all three (the `users` cascade plus the `purge-stream-state` step).
 * We were deleting on demand what we would not disclose on demand. The route
 * test made it worse rather than better: it asserted the CURRENT category list,
 * so it pinned the omission in place instead of catching it.
 *
 * So the registry is paired with a drift guard —
 * `gdpr-export-coverage.test.ts` — which enumerates the Drizzle table objects
 * AT RUNTIME (the technique `scripts/__tests__/tenant-export-columns.test.ts`
 * already uses for the tenant bundle) and fails when a table is in neither
 * list, or is in both, or is excluded without a stated reason. A new table
 * carrying user data therefore cannot reach `master` without someone deciding,
 * HERE, whether a subject access request returns it.
 *
 * THE RULE
 * --------
 * Every `pgTable` exported from `@pagespace/db/schema` appears in exactly one
 * of:
 *
 *   - `EXPORTED_TABLES`  — some collector in `gdpr-export.ts` reads it, and
 *                          the value names the `AllUserData` category it lands
 *                          in, so the mapping is auditable rather than implied.
 *   - `EXCLUDED_TABLES`  — deliberately not carried, with a stated reason.
 *
 * `EXCLUDED_TABLES` is an allowlist on purpose. Leaving a subject's data out of
 * their own export must be a decision someone wrote down, never an omission
 * nobody noticed — and the reason has to survive being read by a regulator, not
 * just by us.
 */

import type { AllUserData } from './gdpr-export';

/** An `AllUserData` key, i.e. a file in the native bundle. */
export type ExportCategory = keyof AllUserData;

/**
 * Table → the export category its rows land in. The value is checked against
 * `AllUserData`'s keys by the type system, so a renamed category breaks the
 * build rather than quietly mislabelling the registry.
 */
export const EXPORTED_TABLES: Readonly<Record<string, ExportCategory>> = {
  users: 'profile',
  drives: 'drives',
  drive_members: 'drives',
  pages: 'pages',
  sheet_tabs: 'sheets',
  sheet_rows: 'sheets',
  channel_messages: 'messages',
  channel_message_attachments: 'messages',
  conversations: 'messages',
  messages: 'messages',
  direct_messages: 'messages',
  direct_message_attachments: 'messages',
  dm_conversations: 'messages',
  files: 'files',
  activity_logs: 'activity',
  system_logs: 'systemLogs',
  api_metrics: 'apiMetrics',
  error_logs: 'errorLogs',
  error_resolutions: 'errorLogs',
  ai_usage_logs: 'aiUsage',
  task_lists: 'tasks',
  task_items: 'tasks',
  sessions: 'sessions',
  notifications: 'notifications',
  display_preferences: 'displayPreferences',
  user_personalization: 'personalization',
  // Machine-authored inferences ABOUT the subject, plus verbatim quotes of
  // their own messages kept as justification — derived personal data under
  // Art 4(1). Exported including rejected and still-pending rows: "we inferred
  // this about you and did not act on it" is exactly the processing a subject
  // access request exists to disclose.
  personalization_candidates: 'personalizationCandidates',
  // Digests the AI wrote FOR the subject from their workspace activity: content addressed to them, carried in full
  // (only when the requesting credential may read the org content it drew on, SEC-2/3 — see export-sign-in-gate).
  pulse_summaries: 'pulseSummaries',
  // The subject's agents' dreams (SLP-3): run on their conversations and credits, so theirs.
  agent_dreams: 'agentDreams',
  // Art 15(3) is a right to a COPY, not to visibility. These were excluded on
  // the reasoning that the subject can read them in Settings — see the
  // `settings` collector for why that was not a basis (review finding).
  user_hotkey_preferences: 'settings',
  user_automation_preferences: 'settings',
  user_toast_notification_preferences: 'settings',
  email_notification_preferences: 'settings',
  // The subject's own per-drive Imago access choices (IMG-4.6a).
  imago_drive_access: 'settings',
  // A preview feature an admin turned on or off for the subject in particular (ADR 0009's byok_model_key).
  feature_flag_user_overrides: 'settings',
  // SLP-2: the subject's agent-message settings, and every notify_user call addressed to them with its outcome.
  user_agent_message_preferences: 'settings',
  agent_message_deliveries: 'settings',
  // Added with this guard — the omission that motivated it.
  agent_workspaces: 'agentWorkspaces',
  // L2·G2 agent accounts: the subject's own accounts (metadata only) and the decisions they gave.
  agent_accounts: 'agentAccounts',
  agent_account_approvals: 'agentAccounts',
  agent_account_bindings: 'agentAccounts',
  agent_account_delegations: 'agentAccounts',
  agent_workspace_shells: 'agentWorkspaces',
  // The subject's workspace MEMBERSHIP and layout. It arrived unregistered
  // with the node model, and it became load-bearing when membership moved into
  // it: which threads a workspace holds, and where each one sits, is a fact
  // about the subject's own working context. It used to live in
  // `conversations.workspaceId` (exported under `collectUserMessages`'s
  // boundary); nothing writes that column any more and this table is the only
  // witness — migration 0256 dropped that column, so the table is not merely
  // the better source, it is the only one.
  agent_workspace_nodes: 'agentWorkspaces',
  // A machine the subject enrolled as a local environment: THEIR device (label, public
  // key, fingerprint, connection times), selected by ownerId. The env it backs stays
  // excluded below as the drive's infrastructure; the device is the subject's.
  drive_env_local: 'localEnvironments',
  // The subject's own scheduled wakeups and watches (SLP-1).
  agent_wakeups: 'agentWakeups',
  // The subject's PERSONAL saved tools and every code snapshot they published
  // (`callable_tools.userId` = subject). A version keeps its code after the
  // source page is deleted, so the page export alone would miss it. Drive tools
  // belong to the drive and are not selected.
  callable_tools: 'savedTools',
  callable_tool_versions: 'savedTools',
  // What the subject's agent ran — or was refused — on local machines (GA wave
  // 3): the request as rendered for a person, the verdict, the exit code, when.
  // Selected by the REQUESTER (`userId`); the same rows serve the machine
  // owner's activity panel, but that is the owner-only route, not Art 15.
  drive_env_grant_audit: 'localEnvironmentActivity',
  // What a local machine will run without asking (the server's mirror of the
  // machine's approvals file). The subject's on two grounds, both selected:
  // they clicked the approval, or it stands on a machine they own.
  drive_env_approvals: 'localEnvironmentApprovals',
  ai_stream_sessions: 'streamState',
  // The durable frame log — the same generated content `ai_stream_sessions.parts`
  // holds, in the form that replaces it once the frame-log writer lands and that
  // column is dropped. Registered WITH its collector at the moment the table was
  // added rather than when its writer arrives, because a table that reaches
  // `master` unexported is precisely the failure this registry exists to catch,
  // and "nothing writes it yet" is a state that expires quietly. Read by
  // `collectUserStreamState`, which owns the Art 15(4) boundary for both tables.
  ai_stream_frames: 'streamState',
  // The subject's own acts of classification: `createdBy` is the person who
  // applied the tag, and for an anchored tag the row carries the passage they
  // selected. The VOCABULARY (`tags`) stays organisation-owned below — the word
  // belongs to the drive, the act of applying it belongs to the person — so the
  // collector joins the name in rather than exporting an opaque id.
  content_tags: 'contentTags',
  // Organizations & Wallets (Spec X-2). The subject's org life and their own
  // money, never another person's: `organizations` carries the orgs they OWN;
  // `org_members` / `org_member_departures` / `drive_join_requests` /
  // `org_guest_holds` are read on the subject's own rows (their seat in an
  // org, that they left one, that they asked to join a drive, a hold parked
  // their access); `wallets` carries their personal root balance;
  // `wallet_funding_legs` and `drive_spend_overrides` are read on
  // `funderUserId`/`userId`, so a leg or switch of theirs is carried and
  // another person's never is (SPEND-9/D18). The org POOL's balance and
  // ledger stay the org's — a member's export carries their seat allowance,
  // carried beside the membership in `orgMembership`.
  organizations: 'organizations',
  org_members: 'orgMembership',
  org_member_departures: 'orgMembership',
  drive_join_requests: 'orgMembership',
  org_guest_holds: 'orgMembership',
  wallets: 'wallet',
  wallet_funding_legs: 'wallet',
  drive_spend_overrides: 'wallet',
  // An agent's own login (ADR 0008). Its owner link, claim time, source, last
  // sign-in and revocation are facts about the subject; the secret and claim
  // token are not exported (see AGENT_IDENTITY_WITHHELD_COLUMNS).
  agent_identities: 'agentIdentity',
};

/**
 * The `agent_identities` columns `collectUserAgentIdentity` selects. Together
 * with {@link AGENT_IDENTITY_WITHHELD_COLUMNS} this is a per-column decision for
 * the table, checked against the schema by the coverage test.
 */
export const AGENT_IDENTITY_EXPORTED_COLUMNS = [
  'userId',
  'ownerUserId',
  'claimedAt',
  'source',
  'lastAuthAt',
  'createdAt',
  'revokedAt',
  'secretVersion',
  'createdByIp',
] as const;

const AGENT_CREDENTIAL_COLUMN =
  'Credential material for the agent account (a SHA3-256 hash or the identifying prefix of its live secret) — disclosing it in a downloadable bundle would help an attacker who obtains the bundle, and it describes a credential, not the subject.';

/** `agent_identities` columns deliberately NOT exported, each with its reason. */
export const AGENT_IDENTITY_WITHHELD_COLUMNS: Readonly<Record<string, string>> = {
  secretHash: AGENT_CREDENTIAL_COLUMN,
  secretPrefix: AGENT_CREDENTIAL_COLUMN,
};

/**
 * Credential and token material. Exporting a LIVE secret would hand an
 * attacker who obtains the bundle (a mailbox, a shared download link) exactly
 * the thing the secret protects — so the security cost of disclosure exceeds
 * the transparency gain, and Art 15(4)'s "rights and freedoms of others"
 * squarely covers it. The FACT of a credential existing is disclosed where it
 * is meaningful: `sessions.json` carries the subject's authentication sessions
 * with device, IP and revocation state, secrets excluded.
 */
const CREDENTIAL_MATERIAL =
  'Live credential/token material — disclosing it in a downloadable bundle would compromise the account it protects; the sessions category discloses the existence and metadata of the subject\'s credentials without the secrets.';

/**
 * Rows that describe OUR infrastructure rather than the subject: fleet
 * pointers, delivery cursors, queue and cache state. They are about how the
 * service runs, not about the person.
 */
const SERVICE_INFRASTRUCTURE =
  'Service infrastructure state (fleet pointers, delivery cursors, queue/cache bookkeeping) — describes how PageSpace runs, not the data subject; carries no content authored by or about them.';

/**
 * Configuration and catalogue rows owned by a DRIVE or by the platform, not by
 * any individual. A drive's roles, its backups, its published pages and the
 * integration catalogue are the controller's or the drive owner's records; a
 * member's own participation in them is already exported under `drives`.
 */
const ORGANISATION_OWNED =
  'Owned by a drive or by the platform, not by the individual — the subject\'s own participation is exported under the drives/pages categories, and the container\'s configuration is another party\'s record.';

/**
 * Content whose SUBSTANCE is already exported through another category, where
 * carrying this table too would only duplicate rows under a second name.
 */
const DUPLICATE_OF_EXPORTED =
  'The substance of these rows is already carried by another export category; a second copy under a different name would add no information to the subject access response.';

/**
 * Derived, ephemeral or reconstructable state with no independent record of
 * the subject's activity: caches, counters, revision heads, transient intents.
 */
const DERIVED_OR_EPHEMERAL =
  'Derived, ephemeral or reconstructable state (caches, counters, revision heads, transient intents) — holds no record of the subject\'s activity that the exported categories do not already hold.';

function withReason(reason: string, ...tables: string[]): Record<string, string> {
  return Object.fromEntries(tables.map((table) => [table, reason]));
}

/**
 * Tables deliberately NOT carried by the Art 15 export, each with the reason
 * that decision was made. The drift guard requires the reason to be
 * substantive, so "n/a" cannot be used to smuggle a table past review.
 */
export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  ...withReason(
    CREDENTIAL_MATERIAL,
    // Sign in with Apple refresh tokens, kept (encrypted) only so account
    // deletion can revoke the Apple authorization. Erased at the deletion
    // request, and by the users cascade.
    'apple_sign_in_tokens',
    'auth_handoff_tokens',
    'device_tokens',
    'email_unsubscribe_tokens',
    'mcp_token_drives',
    'mcp_tokens',
    'oauth_access_tokens',
    'oauth_authorization_codes',
    'oauth_device_codes',
    'oauth_refresh_tokens',
    'passkeys',
    'push_notification_tokens',
    'revoked_service_tokens',
    'socket_tokens',
    'verification_tokens',
    'google_calendar_connections',
    'integration_connections',
    'zoom_connections',
    // The mint log for app-scoped Fly deploy tokens. It records that WE issued a
    // credential to our own build pipeline for a drive's published app — no
    // token value is stored, and nothing in the row is authored by or about the
    // subject.
    'app_deploy_token_mints',
    // The claim ceremony row (ADR 0008): a hashed user code with its approval
    // state — same shape and reasoning as `oauth_device_codes`. The agent's own
    // identity row is exported under `agentIdentity` (below), secrets withheld.
    'agent_claims',
  ),

  ...withReason(
    SERVICE_INFRASTRUCTURE,
    'machine_sprite_reclaims',
    // The published-app teardown outbox — the same fleet-pointer shape as
    // `machine_sprite_reclaims` above, holding a Fly app name awaiting a
    // confirmed kill.
    'app_hosting_reclaims',
    // The agent-account replay ledger (ADR 0004 §2.4): one row per SPENT grant
    // nonce, holding a random nonce, the grant id it was spent by, and two
    // timestamps. No credential, no request, no content — it exists so a
    // one-use grant cannot be presented twice, and rows are swept once the
    // grant they bound could no longer verify. The credentialed action itself
    // IS disclosed, from the hash-chained security audit, not from here.
    'agent_account_grant_nonces',
    // Proof-of-work challenges for the agent signup door (ADR 0008 Decision
    // 10): a hashed random challenge, a difficulty and an expiry, issued
    // before any account exists and bound to no user.
    'agent_signup_challenges',
    // The published-app DEDICATED SUBSCRIPTION teardown outbox — same shape and
    // same reasoning as `app_hosting_reclaims` immediately above, just pointed
    // at a Stripe subscription id instead of a Fly app name. Nothing here is
    // authored by or about the subject: it is provenance for a billing
    // resource this app rescued from a cascade, not a record of anything the
    // subject did or paid.
    'app_hosting_stripe_reclaims',
    // The local mirror of a published app's MACHINE lifecycle — start/stop
    // boundaries kept because Fly retains only the last 20 events per machine.
    // Every column is fleet telemetry: a Fly app name, a machine id, a
    // normalized start/stop, Fly's own event id and a timestamp. Nothing is
    // authored by or about the subject, and the row keys on a `published_apps`
    // id, which is itself the DRIVE's infrastructure record. The money these
    // boundaries produced is exported under the subject's billing categories
    // (`ai_usage_logs`, the credit ledger), which is where a charge is actually
    // evidenced — this table is how we priced the drive's machine, not a record
    // of anything the subject did.
    'published_app_machine_events',
    // The dev-preview RELAY state of a sandbox Sprite: which port a dev server
    // was detected on, the name of the in-sprite relay service bound to 8080,
    // and the Sprite INSTANCE it all belongs to. Every column is fleet
    // plumbing — a VM identity, a port number, a process name, a stop flag —
    // and none of it is authored by or about the subject. The honest
    // objection is that the row exists BECAUSE the subject ran a dev server
    // and PageSpace noticed; but the fact of that activity is already carried
    // under `agentWorkspaces` (the session it happened in, its shells and
    // their scrollback), and this row adds only how OUR proxy reaches it. It
    // keys on the session or env (`workspaceId` / `envId`) the way
    // `published_app_machine_events` keys on an app: the holder is the
    // subject's record; this is our infrastructure's note about the holder.
    'dev_preview_services',
    // The dev-preview single-use GRANT ledger: a random capability id, the
    // holder it opens, the user it was minted for and three timestamps, alive
    // for a one-minute redemption window and swept after. It is the handoff
    // between two of OUR origins — a fact about our ingress, not a record of
    // anything the subject did (the preview they viewed is the holder's
    // session/env, already exported under `agentWorkspaces`). Same shape and
    // reasoning as `dev_preview_services` above; cascades with the user.
    'dev_preview_grants',
    // Machine activity: which machine was in use, from when to when, and who
    // pays. It is the working record the machine-time charge is computed from;
    // the charge itself, with the same machine and times, is in the exported
    // `ai_usage_logs`. It records nothing that was opened, cascades with the
    // payer, and settled rows are removed after 30 days.
    'machine_activity',
    'rate_limit_buckets',
    'siem_delivery_cursors',
    'siem_delivery_receipts',
    'storage_events',
    'stripe_events',
    // App Store Server Notification idempotency claims — the counterpart of `stripe_events`:
    // a notification id, its type and when it was processed, naming no person.
    'app_store_notifications',
    // Uploads in progress: who, how large, what name and where it is going. A finished one becomes
    // a file or attachment, which is exported; the rest are deleted within about a week, and
    // all of them with the user.
    'pending_uploads',
    'integration_providers',
    'incidents',
  ),

  ...withReason(
    ORGANISATION_OWNED,
    // A feature flag's default for everyone: the platform's rollout switch, about no one in particular.
    'feature_flags',
    'drive_agent_members',
    'drive_backup_files',
    'drive_backup_members',
    'drive_backup_pages',
    'drive_backup_permissions',
    'drive_backup_roles',
    'drive_backup_schedules',
    'drive_backups',
    'drive_roles',
    // A persistent per-drive ENVIRONMENT. The row is the
    // drive's infrastructure, not the subject's data: a name, a kind, and
    // pointers at a VM. `createdBy` is audit-only and confers nothing — the env
    // belongs to the drive, is paid for by the drive owner, and is shared by
    // every member — so it is the drive's record in exactly the sense this
    // rationale describes. What the subject actually authored INSIDE an env is
    // their sessions, shells and messages, all of which the export carries
    // under their own categories.
    'drive_envs',
    'drive_share_links',
    'page_permissions',
    'page_share_links',
    'published_pages',
    // Which page each stored 404.html was made from: ids and an address, no content.
    'published_not_found_files',
    // The hosting deployment of a drive's published ENVIRONMENT — the drive's
    // record, exactly as `published_pages` and `drive_envs` above it are. The
    // row keys on `envId`: it is the Fly app an env is served from, and it
    // carries no content of the subject's. What the subject authored lives in
    // the env (exported under its own categories) and in `pages`; this row is
    // infrastructure the drive owns and pays for.
    'published_apps',
    // The Stripe mirror for one published app's DEDICATED (flat monthly) tier —
    // the same answer as `subscriptions` below, for the same reason. It records a
    // recurring charge for a DRIVE's infrastructure: which app is always-on, at
    // which guest size, on which Stripe price, and whether that subscription is
    // paying. `userId` is the buyer (for a personal drive, the owner who pays) and
    // `orgId` the org billed for an org drive's app (WAL-9), so the row says who is
    // billed for the drive's machine rather than anything the subject authored or
    // that describes them. The subject's own billing relationship is
    // already the account-plan `subscriptions` row and the credit ledger, all
    // excluded on this same rationale; the Stripe-side record of the charge is the
    // subject's to obtain from Stripe, and is not duplicated into a PageSpace
    // export by a table whose subject is an app.
    'published_app_subscriptions',
    'custom_domains',
    'global_assistant_config',
    'form_targets',
    'page_webhooks',
    'webhook_triggers',
    'task_triggers',
    'calendar_triggers',
    'workflows',
    'workflow_runs',
    'workflow_run_steps',
    'task_status_configs',
    // The drive's shared VOCABULARY. A tag name is minted once and used by
    // every member; `createdBy` records who happened to type it first and
    // confers nothing. The subject's own USE of the vocabulary is exported as
    // `content_tags` above, with the name joined in.
    'tags',
    'commands',
    'email_broadcasts',
    'broadcast_templates',
    'broadcast_recipients',
    'integration_tool_grants',
    'integration_audit_log',
    'oauth_clients',
    'subscriptions',
    // The App Store counterparts of `subscriptions` (0379): the mirror of an auto-renewable
    // subscription Apple sold, each signed transaction Apple reported (with Apple's price, for
    // our books), and the opaque per-user token StoreKit echoes back. The same answer as
    // `subscriptions`: billing records whose authoritative copy — the purchase history — is
    // the subject's to obtain from Apple (Apple ID › Purchase History). The plan they confer
    // is exported as the user's tier, and the credit they bought as the `wallet` category.
    'app_store_subscriptions',
    'app_store_transactions',
    'app_store_accounts',
    // An ORG's Business subscription (Spec SEAT-1): the org's Stripe linkage, keyed on
    // the org and naming no person. The same answer as `subscriptions` — a billing
    // record whose Stripe-side copy is the org's to obtain from Stripe.
    'org_subscriptions',
    // The verified first payment or gift of that org subscription (SEAT-8): keyed on the
    // org and the Stripe ids, naming no person — the same answer as `org_subscriptions`.
    'org_subscription_funding',
    // X-5 made this the single balance table. The subject's PERSONAL ROOT wallet
    // is their money and is exported (the `wallet` category). What stays out is
    // the rest of the table: an ORG pool's row is the org's money (SPEND-9/D18 —
    // a member's export carries their seat allowance, with their membership),
    // and a drive wallet's row is the drive's budget, disclosed to a
    // consumer only as "can I spend" at call time, not as a copy.
    'wallet_consumer_caps',
    // The per-consumer cap rows on org pools ARE disclosed — as the seat
    // allowance beside the membership (the `orgMembership` category). The rest
    // of the table is the funder's configuration of their own wallet: a cap
    // another funder set, or one the subject set FOR someone else, is that
    // relationship's record, not the subject's.
    // Funds moved into a drive wallet (0318): legs the SUBJECT funded are
    // exported under `wallet` (their donations and their top-ups — the money is
    // theirs and, on a donation, is now the drive's). An org pool's refill legs
    // name the ORG as funder and stay the org's record.
    'automation_skip_notices',
    // When a drive's lead was last told an automation skipped for want of wallet funds
    // (0319, SPEND-6): a per-drive throttle stamp. The notice itself is exported under
    // `notifications`.
    'wallet_debt_notices',
    // When a debt-carrying wallet's funder was last told it is over (0329, WAL-6e): a per-wallet
    // throttle stamp. The notice itself is exported under `notifications`.
    'wallet_cap_alerts',
    // Which WAL-7 cap alert (80% / 100%) was sent for a consumer's window this period (0332): a
    // once-per-threshold throttle stamp. The alert itself is exported under `notifications`.
    'credit_holds',
    // [D-OW-58] ledger rows are the WALLET's financial records. The subject's own money — their
    // personal root wallet — is exported under `wallet`; rows on wallets they do not own (an org
    // pool, a drive wallet: allocation draws, usage, debt landed on a funder) are that wallet's
    // books. On erasure those rows are KEPT with the person anonymised (credit_ledger.userId ON
    // DELETE SET NULL, read as a "former member"); the subject's own root and its rows go with
    // the user row (wallets.userId and credit_ledger.walletId cascade).
    'credit_ledger',
  ),

  ...withReason(
    DUPLICATE_OF_EXPORTED,
    // Reaction/mention/read-state rows point at messages and pages that are
    // exported in full under `messages` and `pages`.
    'channel_message_reactions',
    'channel_read_status',
    'channel_thread_followers',
    'dm_message_reactions',
    'dm_thread_followers',
    'mentions',
    'user_mentions',
    'file_pages',
    'file_conversations',
    'page_versions',
    // The per-cell edit log for sheet content that is exported in full under
    // `sheets`. (Sheet version history is `page_versions`, already excluded
    // above for the same reason.)
    'sheet_changes',
    'user_activities',
    'security_audit_log',
    'task_assignees',
    // Workspace planning links between tasks and lists carry no subject fields.
    'task_dependencies',
    'task_placements',
  ),

  ...withReason(
    DERIVED_OR_EPHEMERAL,
    // A monotonic per-workspace mutation counter and nothing else — one bigint
    // whose only job is to let a client tell a stale snapshot from a fresh one.
    // The rows it counts ARE exported (`agent_workspace_nodes`).
    // Formula dependency edges — derived wholly from the formula text, which is
    // exported verbatim as each cell's `raw` under `sheets`. They are a
    // recompute index, not something the subject authored.
    'sheet_cell_deps',
    'sheet_range_deps',
    'agent_workspace_node_revs',
    'ai_pending_abort_intents',
    'conversation_compactions',
    // BYOK (ADR 0009): a conversation ran on PageSpace's key — a routing mark keyed by conversation id alone, naming no
    // person, derived from AI usage that is exported under `aiUsage`.
    'model_key_managed_conversations',
    // BYOK (ADR 0009): a cleanup reference to a model key's vault material while a save's first write is unconfirmed —
    // ids only (the account's and its plane tenant's), never key material, and gone once the write is known or the
    // material erased. The model-key account's own row is exported under `agentAccounts`.
    'model_key_cleanup_refs',
    'user_page_views',
    'message_drafts',
  ),

  // Individually reasoned — these are the ones where a shared rationale would
  // have been an approximation.
  user_profiles:
    'The identity fields (username, display name, bio, avatar) are already carried in full by the `profile` category, which reads them from `users` — this table holds no personal data the export does not return. Deliberately NOT justified by the subject being able to see their profile in the app: Art 15(3) is a right to a copy, not to visibility, and that reasoning would excuse omitting almost anything.',
  favorites:
    'A pointer list into pages, drives and direct message conversations that the export already carries in full; the ordering of a subject\'s own bookmarks conveys nothing those categories do not.',
  user_dashboards:
    'Layout of the subject\'s dashboard widgets — display arrangement with no content of its own; every widget\'s underlying data is exported under its own category.',
  email_notification_log:
    'Delivery ledger for transactional email (send/bounce/complaint outcomes). The CONTENT of every such message is exported under the notifications category; this table is the transport outcome, held for deliverability and abuse handling.',
  contact_submissions:
    'Submissions to the public contact form, which accepts an arbitrary email address with no authenticated account behind it — there is no reliable link to a user id, so a row cannot be attributed to the subject without guessing. The exception is the item opened when Apple takes a purchase from an AI agent account (billing/apple/apple-agent-purchase): it holds the agent\'s and owner\'s ids and Apple\'s transaction id, no name or address, and repeats the purchase already exported from app_store_transactions. It is kept as the record of a refund decision; once an account is erased its id resolves to nobody.',
  billing_epochs:
    'Deployment-wide instants a billing rule went live (0323; e.g. when organization compute billing began, so accrual from before it is forgiven). One row per rule, keyed by a fixed name and a timestamp — it references no user, org, drive or wallet and holds no personal data, so there is nothing in it to attribute to a subject.',
  feedback_submissions:
    'Product feedback the subject volunteered, retained as a controller record for the legitimate interest of acting on it; the subject holds their own copy of what they wrote at the moment they wrote it.',
  data_subject_requests:
    'The record of the subject\'s own GDPR requests, including this export. Exporting the request log inside its own output is self-referential; the subject is told the outcome of each request directly when it completes.',
  connections:
    'A user-to-user connection is a MUTUAL record naming another person. Art 15(4): the subject\'s access right must not disclose the other party\'s relationships; the subject sees their own connection list in the app.',
  pending_connection_invites:
    'Names another person as inviter or invitee — the same Art 15(4) boundary as connections.',
  pending_invites:
    'A drive invitation naming the inviter and the invited address; the counterparty is another person, and the resulting membership is exported under drives.',
  pending_page_invites:
    'A page invitation naming another person as counterparty — same Art 15(4) boundary as the drive invitations above.',
  calendar_events:
    'Mirrored from the subject\'s external calendar provider (Google/Zoom), where the authoritative copy lives and the provider\'s own export serves it; attendee rows also name other people.',
  calendar_event_drives:
    'Binding rows between mirrored calendar events and drives — meaningless without the mirrored events, which are excluded above.',
  event_attendees:
    'Attendee list of a mirrored calendar event: it is a list of OTHER PEOPLE, which Art 15(4) puts outside the subject\'s access right.',
  // Organizations & Wallets (Wave B1 schema). `organizations`, `org_members`,
  // `org_member_departures`, `drive_join_requests` and `org_guest_holds` moved
  // to EXPORTED_TABLES with the Phase 6 GDPR leaf (Spec X-2): the subject's own
  // org rows are their data. `org_invitations` stays a permanent exclusion on
  // the Art 15(4) boundary.
  org_invitations:
    'An org invitation naming the inviter and the invited address; the counterparty is another person, which is the same Art 15(4) boundary that excludes pending_invites. The invitation carries no content of the subject\'s own beyond an address and a role offered to it.',
  org_domains:
    'An org\'s domain claim (SEC-1): the domain, its public DNS challenge and the hash of a mailed proof link. Organization configuration, not the subject\'s data; the one personal field is createdBy, an attribution the org\'s audit trail also carries. Account deletion nulls it (ON DELETE SET NULL).',
  org_departure_suppressions:
    'PERMANENT, deliberate post-erasure suppression record [D-OW-27], like a do-not-contact list: when a member who left or was removed from an org deletes their account, the org keeps only a KEYED blind index (HMAC-SHA256 under the server index key) of their normalized email, so a new account with that address is not auto-joined back by a verified domain (SEC-1). It holds no user id and no recoverable email, so it cannot be tied to a data subject or exported to one; account deletion WRITES it (the retained minimum) rather than removing it. It goes with the org, and an org Admin can clear it by typing the address.',
  org_audit_outbox:
    'A transient delivery queue for org audit events (AUD-1): each row is an org event staged with its change and deleted once appended to the security audit chain, normally within the same request. It holds ids and counts only (an actor id, never content or names), and the audit chain row it becomes is the record; like the other outboxes it is operational plumbing, not the subject\'s data.',
  // Content safety (0383). No FKs by design — these rows must survive the
  // erasure of whoever they name (packages/db/src/schema/content-safety.ts).
  content_blocks:
    'The content-hash blocklist: a sha256, a category (csam, malware, illegal_other, policy), its source, a case id and the admin who added it. It names no subject except createdBy, an attribution of the admin who acted. That is the operator\'s enforcement record, not the admin\'s personal data.',
  content_scans:
    'A scan-verdict cache keyed by content hash (verdict, provider, scores). It holds no user, page or drive id, so no row can be attributed to a subject.',
  content_cases:
    'Trust-and-safety case records behind takedowns and reports: legal-preservation evidence kept past account erasure. Not in the automated export. (1) For the person whose content a case targets, disclosure could prejudice the investigation of a criminal offence (CSAM, malware). That is the national restriction implementing Art 23(1)(d), to be confirmed with counsel per jurisdiction. Each case also names a reporter, another person (Art 15(4)). (2) For a subject who FILED a report (reporterUserId), the row holds their own reason and contact. But it also names the reported content and its owner, and its status reveals the investigation\'s outcome, so it cannot be exported mechanically. Either subject\'s request is answered by hand through the case process, where each disclosure can be weighed.',
  content_reports:
    'Individual reports filed against a trust-and-safety case: a case id, a category, the reporter\'s own description, its source (signed-in or the public report page), the reporter\'s user id when signed in and an optional contact email. No IP address is stored. It is part of the case record above and is excluded for the same reasons. For the reporter, the row is their own words and contact, but it is tied to a case that names the reported content and its owner, so exporting it mechanically would disclose another person\'s data (Art 15(4)) and could prejudice an investigation (Art 23(1)(d)). For the reported person, it names the reporter. Either subject\'s request is answered by hand through the case process.',
  content_site_holds:
    'Enforcement holds that keep a drive\'s published sites offline: a drive id, a holder key (case:<id> or user:<id>), its source, an optional case id and suspended user id, and the admin who placed it. It is part of the trust-and-safety case record above and is excluded for the same reasons: it is operator enforcement state, and disclosing a case-held drive could prejudice an investigation (Art 23(1)(d)). A hold placed for a suspension names the suspended account, which already learns of its own suspension and the parked sites through the account itself; a request about it is answered by hand through the case process.',
  content_scan_backfill:
    'A single progress row for the background scan of already-published files and avatars (0387): its phase, the last storage key it finished, pass counts and a lease. Counts are totals. The one key it keeps is a cursor, a published asset\'s content-hash key or, during the avatar phase, an avatar object path (which embeds one user id); it is overwritten as the scan moves on and says nothing about that user beyond that their avatar exists. Operational state of the scanner, not the subject\'s data.',
  conversation_moves:
    'The record of a chat being moved from the older global assistant onto the subject\'s Imago page: ids, the settings the chat had before (shared or not, which wallet), the maintenance run and the time. Written by the system, never by the subject, and it holds no title or message; the chat itself is exported in full. It goes with the chat and with the account.',
  user_builtin_agents:
    'System pointers from a built-in agent key (imago; the retired imago-planner and imago-researcher pointers are dropped at the subject\'s next provisioning) to the AI_CHAT page provisioned for the subject; nothing in a row is authored by the subject. The agent pages are exported with the subject\'s Home drive like any other page (id, title, type, content); their system prompt and enabled tools are not exported — they are copied from the code registry, not authored by the subject.',
};

/** Every table the registry has a decision for. */
export function registeredTables(): string[] {
  return [...Object.keys(EXPORTED_TABLES), ...Object.keys(EXCLUDED_TABLES)];
}
