/**
 * `createAccountAuthority` — the account authority (L2·G2; ADR 0004 §7
 * `authority-executor.ts`): the one place the web process creates, lists,
 * revokes and USES agent accounts. I/O only: every decision is a pure module
 * (`decideAccountCreatePermission`, `decideAccountCreation`,
 * `decideAccountAccess`, `authorize`, `toSafeAccount`, `planeBindingsFor`);
 * this file fetches their facts and acts on their verdicts.
 *
 * It holds the grant-signing key (ADR 0005 §3.4 lists it as the web process's
 * one plane credential besides ingress) and NO store identity: material goes
 * to the plane once, at creation (`put`), and is never read back. Use is a
 * signed, one-use, ≤15-minute grant the plane verifies independently before
 * it resolves anything.
 *
 * Every refusal toward a model is a typed reason carrying no account facts;
 * an account the caller may not use is `account_unavailable`, exactly as a
 * missing one.
 *
 * Changing what an account may do (slice 2: its sites and standing policy, the
 * agent pages a user-owned account is attached to) is a `rebind` of the
 * plane's bindings, then the main-DB row. The plane is the judge of
 * narrowing: an edit that only narrows needs the `grant` permission alone; one
 * that widens also needs a fresh step-up, which this authority turns into an
 * `OwnerConsent` signed under the consent key — and the plane accepts it only
 * from a consenter it pinned. Every rebind starts from the plane's own stored
 * policy version (`describe`), so a rebind that landed while its response was
 * lost is never re-applied over itself. Delegations (unattended use) are
 * main-DB rows the plane verifier reads by id; creating one is widening, so
 * it needs step-up too.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AccountOwnerRef, AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AccountId } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, ConversationId, RunId, SessionId, DriveId, GrantId, HashBytes, Nonce, PresenterKeyId, RequestDigest, UserId } from './grant';
import type { AccountAccessLevel } from '../permissions/account-permissions';
import type { ApprovalSubject, CanonicalRequestInput, OperationRegistry } from './canonical-request';
import type { AuthorityKey } from './account-authority-key';
import type { AgentAccountRepository } from './agent-account-repository';
import type { ModelKeyCleanupRepository } from './model-key-cleanup-repository';
import type { AccountFactsRepository } from './account-facts-repository';
import type { PlaneClient } from './plane-client';
import type { PlaneHttpKind, PlanePutBody } from './executor/plane-wire';
import type { AccountBindingSummary, AccountDelegationSummary } from './agent-account-repository';
import type { ConsentId, DelegationFact, DelegationId } from './grant';
import type { AccountApprovalPolicy, UsageCounters } from './approval';
import type { PlaneScope } from './store/store-adapter';
import { decideAccountEdit, autoApproveOf, type AccountEdit, type AccountEditRefusal } from './decide-account-edit';
import { isScopeNarrowing } from './store/is-scope-narrowing';
import { mintOwnerConsent } from './mint-owner-consent';
import { GENERIC_REQUEST_OPERATION, type CreatableAccountKind } from './decide-account-creation';
import { GOOGLE_ORIGINS } from './registry/google-operations';
import { decideGoogleEnrollment, GOOGLE_IDENTITY_SCOPES, GOOGLE_SERVICES, type GoogleEnrollmentInput, type GoogleEnrollmentVerdict } from './oauth/google-enrollment';
import type { PlaneOAuthExchangeResult, PlaneSshHostKeyResult } from './executor/plane-wire';
import type { SshExecutionResult } from './executor/decide-ssh-result';
import { authorizeSsh, authorizeBrowserLogin, authorizeInference } from './authorize';
import { decidePasswordAccount, type PasswordAccountInput, type PasswordAccountRefusal } from './password/decide-password-account';
import type { FillSealKey, SealedFill } from './password/fill-seal';
import type { BrowserFillResult } from './executor/browser-fill-executor';
import { decideModelKeyInput, type InferenceCall, INFERENCE_ORIGIN, isModelKeyAccount, MODEL_KEY_ACCOUNT_NAME, MODEL_KEY_DELEGATION_TTL_MS, MODEL_KEY_PLACEMENT, MODEL_KEY_PROVIDER_SLUG, MODEL_KEY_SCOPE, modelKeyApprovalPolicy, modelKeyLockKey, MODEL_KEY_CHECK_TIMEOUT_MS } from './inference/model-key';
import { decideSshAccount, type SshAccountInput, type SshAccountVerdict } from './ssh/decide-ssh-account';
import { normalizeSshTarget, sshTargetOf } from './ssh/ssh-command';
import type { ReleasedResponse } from './filter-response';
import type { LoginOwnership } from './decide-acknowledgment';
import type { KeyPlacement, AccountCreationRefusal } from './decide-account-creation';
import type { AuthorizeCaller, AuthorizeRefusal } from './authorize';
import { decideAccountCreatePermission } from '../permissions/decide-account-create-permission';
import { decideAccountAccess } from '../permissions/decide-account-access';
import { decideAccountListView } from '../permissions/decide-account-list-view';
import { isDriveWithinCredentialScope } from '../agent-workspaces/credential-scope';
import { decideAccountCreation } from './decide-account-creation';
import { deriveTenantId } from './store/derive-tenant-id';
import { planeBindingsFor, ownerRefOf } from './plane-bindings-for';
import { toSafeAccount, type SafeAccount } from './to-safe-account';
import { authorize, pagePermissionSuffices } from './authorize';
import type { AccessActor } from '../permissions/access-actor';
import { signGrant } from './sign-grant';
import { settleFirstPut } from './settle-first-put';
import { renderApprovalBody } from './render-approval-body';
import { renderApprovalMail } from './render-approval-mail';
import { renderApprovalSubject } from './render-approval-subject';
import { createSavedSessions, isSavedSessionRow, type SavedSessions } from './saved-session-authority';
import { decideSessionPolicyEdit, sessionPolicyOf, sessionPolicySetterOf, storedSessionPolicy, type SessionPolicy, type SessionPolicyEditVerdict } from './password/session-policy';

/** How long a human's allow-once decision stays redeemable. */
const APPROVAL_TTL_MS = 10 * 60_000;
/** A grant is minted for one immediate request. */
const GRANT_TTL_MS = 60_000;
/** The longest an unattended-use delegation may run before a human renews it. */
export const MAX_DELEGATION_MS = 90 * 24 * 60 * 60_000;
const MIN_DELEGATION_MS = 5 * 60_000;
/** An account attached to more agents than this would no longer fit the plane's bound-page read. */
export const MAX_BOUND_AGENT_PAGES = 50;
const ZERO_USAGE: UsageCounters = { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 };

export type AccountOwnerTarget = { readonly kind: 'user' } | { readonly kind: 'agent_page'; readonly agentPageId: string };
export type AccountListTarget = AccountOwnerTarget | { readonly kind: 'imago'; readonly agentPageId: string };
export type OAuthEnrollmentTarget = { readonly owner: AccountOwnerTarget; readonly input: GoogleEnrollmentInput } | { readonly reconnectAccountId: string };

export type CreateAccountInput = {
  /** Defaults to `api_key`. A `bearer` token is always sent as `Authorization: Bearer <token>`. */
  readonly kind?: CreatableAccountKind;
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly ownership: LoginOwnership;
  readonly acknowledged: boolean;
  readonly apiKey: string;
  readonly placement: KeyPlacement;
  readonly allowGenericRequests: boolean;
};

export type CreateAccountResult =
  | { readonly ok: true; readonly account: SafeAccount }
  | AccountCreationRefusal
  | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' | 'plane_unavailable' | 'store_refused' };

export type AccountOperationResult =
  | { readonly ok: true; readonly response: ReleasedResponse }
  | Exclude<AuthorizeRefusal, { readonly reason: 'approval_required' }>
  | { readonly ok: false; readonly reason: 'approval_required'; readonly digest: RequestDigest; readonly subject: ApprovalSubject; readonly stepUp: boolean }
  | { readonly ok: false; readonly reason: 'refused' | 'upstream_unreachable' | 'outcome_unknown' | 'outcome_unrecorded' | 'audit_unavailable' | 'plane_unavailable' };

/** A step-up the route consumed for this account change; its id is signed into the consent. */
export type StepUpProof = { readonly challengeId: string };

/** What the person who manages an account sees and edits (never material, never versions). */
export type AccountSettings = {
  readonly account: SafeAccount;
  /** The standing "allow without asking" policy, or null when every request asks. */
  readonly autoApprove: { readonly enabled: true; readonly maxUsesPerHour: number; readonly until: number | null; readonly classes: readonly ('read' | 'write')[] } | null;
  /** Uses in the policy's rolling hour, from the plane's ledger; null when it could not be read. */
  readonly usesThisHour: number | null;
  /** A website login's saved-sign-in settings (slice 4c); null for every other kind. */
  readonly sessionPolicy: SessionPolicy | null;
  readonly bindings: readonly AccountBindingSummary[];
  readonly delegations: readonly AccountDelegationSummary[];
  /** Only the owner of a user-owned account can attach it to agents. */
  readonly canBind: boolean;
};

export type AccountChangeRefusal =
  | AccountEditRefusal
  | {
      readonly ok: false;
      readonly reason:
        | 'account_unavailable'
        /** The change widens what the account may do: retry with a fresh step-up. */
        | 'step_up_required'
        /** No consent key is configured: nothing can be widened. */
        | 'consent_unavailable'
        /** The plane did not pin this human as a consenter for the account. */
        | 'not_a_consenter'
        /** Someone else changed the account meanwhile: reload and retry. */
        | 'conflict'
        | 'plane_unavailable'
        | 'store_refused'
        | 'page_unavailable'
        /** Unattended runs cannot answer approval prompts: they need "allow without asking" on. */
        | 'auto_approve_required'
        | 'expiry_invalid'
        /** The account is attached to as many agents as it can be. */
        | 'bindings_full'
        | 'delegation_unavailable';
    };

export type AccountChangeResult = { readonly ok: true; readonly settings: AccountSettings } | AccountChangeRefusal | Extract<SessionPolicyEditVerdict, { readonly ok: false }>;

export type OAuthEnrollmentRefusal =
  | Extract<GoogleEnrollmentVerdict, { readonly ok: false }>
  | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' | 'plane_unavailable' | 'store_refused' | 'legacy_identity_unavailable' }
  | { readonly ok: false; readonly reason: 'provider_refused'; readonly detail: Extract<PlaneOAuthExchangeResult, { readonly ok: false }>['reason'] };

export type SshCommandResult =
  | SshExecutionResult
  | Exclude<AuthorizeRefusal, { readonly reason: 'approval_required' }>
  | { readonly ok: false; readonly reason: 'approval_required'; readonly digest: RequestDigest; readonly subject: ApprovalSubject; readonly stepUp: boolean }
  | { readonly ok: false; readonly reason: 'plane_unavailable' };

/** Who is making one model call on their own key (ADR 0009). A model call is the person's, never an agent page's. */
export type InferenceCaller = {
  readonly userId: UserId;
  /** The live session driving the call; null = unattended (a workflow, a cron, an agent-to-agent hop): the person's inference delegation stands for them. */
  readonly sessionId: SessionId | null;
  readonly conversationId: ConversationId;
  readonly runId: RunId;
};

export type InferenceRefusal = {
  readonly ok: false;
  /**
   * `no_model_key`: the person has no usable key. `limits_exceeded`: the hourly or concurrency ceiling.
   * Everything else means the call never reached OpenRouter, or may have (`outcome_unknown`).
   */
  readonly reason: 'no_model_key' | 'request_refused' | 'limits_exceeded' | 'refused' | 'upstream_unreachable' | 'audit_unavailable' | 'plane_unavailable' | 'outcome_unknown';
};

/**
 * A refused model-key change, for logs only: which step failed and the plane's own reason code
 * (`put:store_unavailable`, `lock_busy`, `retire_failed`). Never material or any part of it.
 */
export type ModelKeyFailureReport = { readonly operation: 'set' | 'remove'; readonly userId: string; readonly reason: string; readonly cause: string };

/** A result as the model-key steps build it: a refusal may carry its `cause`, which is reported and then dropped. */
type ModelKeyRefusal = Extract<ModelKeyChangeResult, { readonly reason: 'key_invalid' | 'key_rejected' | 'plane_unavailable' | 'store_refused' | 'conflict' }>;
type ModelKeyStepResult = ModelKeyChangeResult | (ModelKeyRefusal & { readonly cause: string });

export type ModelKeyChangeResult =
  /** `verified`: OpenRouter accepted the key when it was added; false when the check could not run (the key is kept). */
  | { readonly ok: true; readonly account: SafeAccount | null; readonly verified?: boolean }
  /**
   * `key_rejected`: OpenRouter refused the key; it was revoked at once and the previous key, if any, kept.
   * `conflict`: another save or removal of this person's key is running; nothing was changed — retry after it.
   */
  | { readonly ok: false; readonly reason: 'key_invalid' | 'key_rejected' | 'plane_unavailable' | 'store_refused' | 'conflict' }
  /**
   * The NEW key is stored and is the one calls use (`account`, `verified` as on success), but at least one
   * previous key could not be revoked and is still active. Not a failure of the new key; the previous key
   * stays listed as active, and the next save or removal retries its revocation.
   */
  | { readonly ok: false; readonly reason: 'previous_key_active'; readonly account: SafeAccount; readonly verified: boolean };

/** What the authority answers a website login: the login sealed to the browser worker, or why not. */
export type BrowserLoginResult =
  | { readonly ok: true; readonly sealed: SealedFill; readonly fillId: string; readonly expiresAt: number; readonly origin: string }
  | Exclude<AuthorizeRefusal, { readonly reason: 'approval_required' }>
  | { readonly ok: false; readonly reason: 'approval_required'; readonly digest: RequestDigest; readonly subject: ApprovalSubject; readonly stepUp: boolean }
  /** The browser could not hand out a fill key (not running, busy, a person has it): nothing was sealed. */
  | { readonly ok: false; readonly reason: 'browser_unavailable' }
  | Extract<BrowserFillResult, { readonly ok: false }>
  | { readonly ok: false; readonly reason: 'plane_unavailable' };

export type AccountAuthority = Pick<SavedSessions, 'saveBrowserSession' | 'requestSessionRestore' | 'signOutSession' | 'hasSchedulableSavedSession' | 'invalidateRestoredSession'> & {
  /** A website login's saved-sign-in settings. Widening (longer, reuse without asking, scheduled runs) needs step-up; any change signs everyone out. */
  readonly updateSessionPolicy: (input: { readonly actor: AccessActor; readonly accountId: string; readonly policy: SessionPolicy; readonly stepUp: StepUpProof | null }) => Promise<AccountChangeResult>;
  /** The person's active model key, as safe metadata (never the key); null when they have none. */
  readonly getModelKey: (input: { readonly actor: AccessActor }) => Promise<SafeAccount | null>;
  /** Store a new model key (write-only to the plane) with its bounded policy and inference delegation, retiring any previous one. */
  readonly setModelKey: (input: { readonly actor: AccessActor; readonly apiKey: string }) => Promise<ModelKeyChangeResult>;
  /** Revoke the person's model key; their calls go back to PageSpace's key. */
  readonly removeModelKey: (input: { readonly actor: AccessActor }) => Promise<ModelKeyChangeResult>;
  /** One model call on the person's own key, streamed through the plane's inference executor. */
  readonly requestInference: (input: { readonly caller: InferenceCaller; readonly body: string; readonly call?: InferenceCall; readonly signal?: AbortSignal }) => Promise<{ readonly ok: true; readonly response: Response } | InferenceRefusal>;
  readonly createAccount: (input: { readonly actor: AccessActor; readonly owner: AccountOwnerTarget; readonly input: CreateAccountInput }) => Promise<CreateAccountResult>;
  /** `allowedDriveIds`: the caller's credential ceiling (`[]` = none); accounts outside it are not listed. */
  readonly listAccounts: (input: { readonly actor: AccessActor; readonly owner: AccountListTarget; readonly allowedDriveIds?: readonly string[] }) => Promise<readonly SafeAccount[] | null>;
  readonly listManagedImagoAccounts: (input: { readonly actor: AccessActor }) => Promise<{ readonly pageId: string; readonly accounts: readonly SafeAccount[] } | null>;
  readonly revokeAccount: (input: { readonly actor: AccessActor; readonly accountId: string }) => Promise<{ readonly ok: true; readonly account: SafeAccount } | { readonly ok: false; readonly reason: 'account_unavailable' | 'plane_unavailable' }>;
  /** `actor`: the acting human's credential; it must be `caller.actingHumanUserId`. */
  readonly requestOperation: (input: { readonly actor: AccessActor; readonly caller: AuthorizeCaller; readonly accountId: string; readonly request: CanonicalRequestInput }) => Promise<AccountOperationResult>;
  readonly approveRequest: (input: {
    readonly actor: AccessActor;
    readonly sessionId: string;
    readonly accountId: string;
    readonly requestDigest: string;
    /** A consumed step-up bound to this exact request — required for a `privilege` operation (e.g. sharing a Drive file). */
    readonly stepUp?: StepUpProof | null;
  }) => Promise<{ readonly ok: true; readonly approvalId: ApprovalId; readonly expiresAt: number } | { readonly ok: false; readonly reason: 'account_unavailable' }>;
  /** The account's permissions as its manager sees them; `account_unavailable` for anyone without `manage`. */
  readonly describeAccount: (input: { readonly actor: AccessActor; readonly accountId: string }) => Promise<AccountChangeResult>;
  readonly updateAccount: (input: { readonly actor: AccessActor; readonly accountId: string; readonly edit: AccountEdit; readonly stepUp: StepUpProof | null }) => Promise<AccountChangeResult>;
  /** Attach a user-owned account to an agent page the owner can edit. Always widening: needs step-up. */
  readonly bindAccount: (input: { readonly actor: AccessActor; readonly accountId: string; readonly agentPageId: string; readonly stepUp: StepUpProof | null }) => Promise<AccountChangeResult>;
  readonly unbindAccount: (input: { readonly actor: AccessActor; readonly accountId: string; readonly agentPageId: string }) => Promise<AccountChangeResult>;
  /** Let unattended runs (schedules, workflows) the actor starts on this agent page use the account, until `expiresAt`. */
  readonly createDelegation: (input: { readonly actor: AccessActor; readonly accountId: string; readonly agentPageId: string; readonly expiresAt: number; readonly stepUp: StepUpProof | null }) => Promise<AccountChangeResult>;
  readonly revokeDelegation: (input: { readonly actor: AccessActor; readonly accountId: string; readonly delegationId: string }) => Promise<AccountChangeResult>;
  /** The host key a server presents, for the person to confirm before an SSH account is created. */
  readonly probeSshHost: (input: { readonly actor: AccessActor; readonly owner: AccountOwnerTarget; readonly host: string; readonly port: number | null }) => Promise<
    | { readonly ok: true; readonly target: string; readonly fingerprint: string; readonly algorithm: string }
    | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' | 'host_invalid' | 'port_invalid' | 'plane_unavailable' }
    | Extract<PlaneSshHostKeyResult, { readonly ok: false }>
  >;
  /** Create an SSH account: the plane generates the key and pins the confirmed host key; only the PUBLIC key comes back, to install on the server. */
  readonly createSshAccount: (input: { readonly actor: AccessActor; readonly owner: AccountOwnerTarget; readonly input: SshAccountInput }) => Promise<
    | { readonly ok: true; readonly account: SafeAccount; readonly publicKey: string }
    | Extract<SshAccountVerdict, { readonly ok: false }>
    | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' | 'plane_unavailable' | 'store_refused' }
  >;
  /** Create a website login: the password (and TOTP setup) goes to the plane once; the row keeps the username only. */
  readonly createPasswordAccount: (input: { readonly actor: AccessActor; readonly owner: AccountOwnerTarget; readonly input: PasswordAccountInput }) => Promise<
    { readonly ok: true; readonly account: SafeAccount } | PasswordAccountRefusal | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' | 'plane_unavailable' | 'store_refused' }
  >;
  /**
   * Log the browser in to one of a website login's sites. Authorized like any use (`authorizeBrowserLogin`:
   * privilege, so a stepped-up approval of this exact login); only then is the browser asked for a one-time
   * fill key (`prepareSeal`), the approval spent, and the plane asked to seal the login to that key. The
   * answer is the sealed blob for the caller to relay to the browser — never the password.
   */
  readonly requestBrowserLogin: (input: {
    readonly actor: AccessActor;
    readonly caller: AuthorizeCaller;
    readonly accountId: string;
    readonly origin: string;
    readonly prepareSeal: () => Promise<FillSealKey | null>;
  }) => Promise<BrowserLoginResult>;
  /** `actor`: the acting human's credential; it must be `caller.actingHumanUserId`. */
  readonly requestSshCommand: (input: { readonly actor: AccessActor; readonly caller: AuthorizeCaller; readonly accountId: string; readonly command: string; readonly stdin: string }) => Promise<SshCommandResult>;
  /**
   * Before sending a person to Google: may they connect an account for this owner, and what to ask for.
   * Nothing is written. The same checks run again at `completeOAuthEnrollment`.
   */
  readonly prepareOAuthEnrollment: (input: { readonly actor: AccessActor } & OAuthEnrollmentTarget) => Promise<{ readonly ok: true; readonly requestedScopes: readonly string[] } | OAuthEnrollmentRefusal>;
  /** After Google redirected back: the plane exchanges the code and stores the tokens; the row records the version and the account's email. */
  readonly completeOAuthEnrollment: (input: {
    readonly actor: AccessActor;
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  } & OAuthEnrollmentTarget) => Promise<{ readonly ok: true; readonly account: SafeAccount; readonly email: string } | OAuthEnrollmentRefusal>;
};

export type AccountAuthorityDeps = {
  readonly accounts: AgentAccountRepository;
  readonly facts: AccountFactsRepository;
  readonly plane: PlaneClient;
  readonly authorityKey: AuthorityKey;
  readonly presenterKeyId: PresenterKeyId;
  readonly registry: OperationRegistry;
  /** The step-up consent key (its public half is the plane's `AGENT_ACCOUNTS_CONSENT_PUBLIC_KEY`); null = nothing can be widened. */
  readonly consentKey: { readonly sign: (message: Uint8Array) => Uint8Array } | null;
  /**
   * Serializes changes to ONE account across every web replica (a main-DB advisory lock): describe →
   * rebind → record must not interleave, or the plane and the row end at different versions and every
   * grant fails. `busy` when another change holds it.
   */
  /** The origins each provider's accounts may be pinned to (default: Google's APIs); an edit never adds another. */
  readonly providerOrigins?: Readonly<Record<string, readonly string[]>>;
  /** `fn` gets the lock's loss signal: aborted once exclusion is gone (its connection died), for steps that need it. */
  readonly lockAccount: <T>(
    accountId: string,
    fn: (lockLost?: AbortSignal) => Promise<T>,
  ) => Promise<{ readonly acquired: true; readonly result: T; readonly lockLost?: boolean } | { readonly acquired: false; readonly reason?: 'busy' | 'unavailable' }>;
  /** How long a save waits for the key check; defaults to `MODEL_KEY_CHECK_TIMEOUT_MS`. */
  readonly modelKeyCheckTimeoutMs?: number;
  /** Told of every refused model-key save or removal, with the step and the plane's reason code (web logs it). */
  readonly reportModelKeyFailure?: (report: ModelKeyFailureReport) => void;
  /** Model-key cleanup refs (ADR 0009): written before a model key's first vault write, cleared once it is known. */
  readonly modelKeyCleanup: Pick<ModelKeyCleanupRepository, 'record' | 'clear'>;
  /** SHA3-256. */
  readonly hash: HashBytes;
  /** SHA-256 (an SSH command's body digest); defaults to node:crypto. */
  readonly sha256?: HashBytes;
  readonly now: () => number;
  readonly newId?: () => string;
  /**
   * End the live browsers that hold, or held, a sign-in from a login (one person's, or anyone's) — a sign-out, a revoke,
   * an edit, a detach or a settings change ends the browser's own sign-in too, not only the saved copy. Web wires its
   * browser client; absent elsewhere.
   */
  readonly endLiveSignIns?: (input: { readonly loginAccountId: string; readonly userId: string | null }) => Promise<void>;
};

/** An SSH account's pinned target, or null for any other account. */
const sshTargetOfRow = (row: AgentAccountRecord) => (row.kind === 'ssh_key' && row.allowedOrigins.length === 1 ? (sshTargetOf(row.allowedOrigins[0]!)?.target ?? null) : null);

const refused = (reason: Extract<AccountChangeRefusal, { readonly reason: string }>['reason']): AccountChangeRefusal => ({ ok: false, reason }) as AccountChangeRefusal;

function refOf(row: Pick<AgentAccountRecord, 'tenantId' | 'id' | 'kind'>): { tenantId: string; accountId: string; kind: PlaneHttpKind } {
  return { tenantId: row.tenantId, accountId: row.id, kind: row.kind as PlaneHttpKind };
}

const defaultId = () => randomBytes(18).toString('base64url');

export function createAccountAuthority(input: AccountAuthorityDeps): AccountAuthority {
  const deps = { ...input, sha256: input.sha256 ?? ((bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')) };
  const newId = deps.newId ?? defaultId;

  // Keep page-bound credentials and unattended grants on their original principal.
  // Personal credentials otherwise go through the same grant path as the Global Assistant.
  async function resolveRunCaller(caller: AuthorizeCaller, row: AgentAccountRecord | null): Promise<AuthorizeCaller | null> {
    if (caller.agentPageId === null) return caller;
    const imago = await deps.facts.findImago({ pageId: caller.agentPageId });
    if (imago === null) return caller;
    if (imago.userId !== caller.actingHumanUserId) return null;
    if (row?.ownerKind !== 'user') return caller;
    if (caller.sessionId === null) {
      const bound = await deps.accounts.boundAgentPageIds(row.id);
      if (bound.includes(caller.agentPageId) && await deps.accounts.activeDelegation({
        accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: caller.actingHumanUserId, now: deps.now(),
      })) return caller;
    }
    return { ...caller, agentPageId: null };
  }

  /** `decideAccountAccess` for a human managing or approving from the account's own context (live session). */
  async function accessOf(row: AgentAccountRecord, actor: AccessActor): Promise<AccountAccessLevel> {
    const actorUserId = actor.userId as UserId;
    const agentPageId = (row.ownerAgentPageId ?? null) as AgentPageId | null;
    const role = row.ownerDriveId === null ? null : await deps.facts.driveRole({ driveId: row.ownerDriveId, actor });
    const permission = agentPageId === null ? 'none' : await deps.facts.pagePermission({ actor, pageId: agentPageId });
    const access = decideAccountAccess({
      facts: {
        accountId: row.id as AccountId,
        kind: row.kind,
        status: row.status,
        owner: ownerRefOf(row),
        accountDriveId: (row.ownerDriveId ?? null) as DriveId | null,
        actorUserId,
        actingHumanUserId: actorUserId,
        humanDriveRole: role,
        humanCanEditAgentPage: permission === 'edit',
        agentPageId,
        agentBoundToAccount: false,
        delegation: { kind: 'live_session' },
        sessionHttpEnabled: row.sessionHttpEnabled,
        callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
        ceilingAdmitsAccount: true,
      },
    });
    // `use` is held to the same page-permission bar as `authorize`, so an approval cannot be given by someone who could not make the call.
    return { ...access, use: access.use && pagePermissionSuffices(row, { agentPageId }, { agentPagePermission: permission }) };
  }

  /** Revoke one account (no cascade). */
  async function revokeOne({ actor, accountId }: { readonly actor: AccessActor; readonly accountId: string }): Promise<{ readonly ok: true; readonly account: SafeAccount } | { readonly ok: false; readonly reason: 'account_unavailable' | 'plane_unavailable' }> {
    const row = await deps.accounts.find(accountId);
    if (row === null || !(await accessOf(row, actor)).manage) return { ok: false, reason: 'account_unavailable' };
    if (row.ownerAgentPageId !== null && row.providerSlug === 'google') {
      const imago = await deps.facts.findImago({ pageId: row.ownerAgentPageId });
      if (imago !== null && imago.userId !== actor.userId) return { ok: false, reason: 'account_unavailable' };
    }
    const ref = refOf(row);
    if (row.credentialVersion === 0) {
      // A not-ready account: its first put may not have committed yet, or committed without a plane record to
      // revoke (second review MED-1). Mark the row revoked FIRST, then erase outright: a put that commits after this
      // erase is erased by the creation itself (`settleFirstPut` re-reads the row and sees it revoked).
      const marked = await deps.accounts.markRevoked({ id: row.id, at: deps.now() });
      if (marked === null) return { ok: false, reason: 'account_unavailable' };
      const erased = await deps.plane.delete({ ref });
      if (erased.ok || erased.reason === 'not_found') return { ok: true, account: toSafeAccount({ row: marked }) };
      // Revoked and unusable already. A put may have committed meanwhile: broker-deny the ref at the plane too (so the
      // plane refuses it on its own, whatever the main DB says), then leave the erase durably pending for the sweep.
      await deps.plane.revoke({ ref }).catch(() => undefined);
      await deps.accounts.markErasePending({ id: row.id, at: deps.now() });
      const pending = await deps.accounts.find(row.id);
      return { ok: true, account: toSafeAccount({ row: pending ?? marked }) };
    }
    const done = await deps.plane.revoke({ ref });
    if (!done.ok && done.reason !== 'not_found') return { ok: false, reason: 'plane_unavailable' };
    const marked = await deps.accounts.markRevoked({ id: row.id, at: deps.now() });
    return marked === null ? { ok: false, reason: 'account_unavailable' } : { ok: true, account: toSafeAccount({ row: marked }) };
  }

  const sessions = createSavedSessions({
    accounts: deps.accounts,
    facts: deps.facts,
    plane: deps.plane,
    authorityKey: deps.authorityKey,
    presenterKeyId: deps.presenterKeyId,
    hash: deps.hash,
    sha256: deps.sha256,
    now: deps.now,
    newId,
    grantTtlMs: GRANT_TTL_MS,
    accessOf,
    resolveRunCaller,
    lockAccount: deps.lockAccount,
    endLiveSignIns: deps.endLiveSignIns,
  });

  function listSafeAccounts(rows: readonly AgentAccountRecord[], actor: AccessActor, owner: AccountListTarget) {
    return Promise.all(rows.map(async (row) => {
      if (row.kind !== 'password' || row.status !== 'active') return toSafeAccount({ row });
      const signIn = { loginAccountId: row.id, userId: actor.userId };
      const signedInUntil = await sessions.signedInUntil({
        ...signIn,
        agentPageId: owner.kind === 'user' ? undefined : owner.agentPageId,
      });
      return toSafeAccount({ row, signedInUntil });
    }));
  }

  async function ownerRefFor(owner: AccountOwnerTarget, actorUserId: UserId): Promise<AccountOwnerRef | null> {
    if (owner.kind === 'user') return { kind: 'user', userId: actorUserId };
    const driveId = await deps.facts.pageDrive(owner.agentPageId);
    return driveId === null ? null : { kind: 'agent_page', agentPageId: owner.agentPageId, driveId };
  }

  async function settingsOf(row: AgentAccountRecord): Promise<AccountSettings> {
    const now = deps.now();
    const [bindings, delegations, usage] = await Promise.all([
      deps.accounts.listBindings(row.id),
      deps.accounts.listDelegations({ accountId: row.id, now }),
      row.approvalPolicy === null || row.status !== 'active' ? Promise.resolve(null) : deps.plane.usage({ ref: refOf(row) }),
    ]);
    return {
      account: toSafeAccount({ row }),
      autoApprove: autoApproveOf(row.approvalPolicy),
      usesThisHour: usage !== null && usage.ok ? usage.usesThisHour : null,
      sessionPolicy: row.kind === 'password' ? sessionPolicyOf(row.sessionPolicy) : null,
      bindings,
      delegations,
      canBind: row.ownerKind === 'user',
    };
  }

  /** The row, when the actor may change it (`grant`) and it is live; null otherwise. */
  async function changeable(accountId: string, actor: AccessActor): Promise<AgentAccountRecord | null> {
    const row = await deps.accounts.find(accountId);
    // A model key is changed only through set/removeModelKey: no origins, bindings or delegations of its own (ADR 0009).
    // A saved sign-in is changed only through its login (settings, sign out, revoke): never edited, bound or delegated itself.
    if (row === null || row.status !== 'active' || row.credentialVersion < 1 || isModelKeyAccount(row) || isSavedSessionRow(row)) return null;
    return (await accessOf(row, actor)).grant ? row : null;
  }

  /**
   * Push the account's next scope to the plane, then report what the DB must record. `next` is what
   * changes on the row; `boundAgentPageIds` the unrevoked bindings the plane must hold.
   */
  async function rebindTo({
    row,
    next,
    boundAgentPageIds,
    actor,
    stepUp,
  }: {
    readonly row: AgentAccountRecord;
    readonly next: { readonly allowedOrigins: readonly string[]; readonly approvalPolicy: AccountApprovalPolicy | null };
    readonly boundAgentPageIds: readonly AgentPageId[];
    readonly actor: AccessActor;
    readonly stepUp: StepUpProof | null;
  }): Promise<{ readonly ok: true; readonly policyVersion: number } | AccountChangeRefusal> {
    const currentBound = await deps.accounts.boundAgentPageIds(row.id);
    const current = planeBindingsFor({ row, boundAgentPageIds: currentBound, hash: deps.hash }).scope;
    const candidate = planeBindingsFor({ row: { ...row, ...next, allowedOrigins: [...next.allowedOrigins] }, boundAgentPageIds, hash: deps.hash }).scope;
    const widens = !isScopeNarrowing({ stored: current, next: candidate });
    if (widens && stepUp === null) return refused('step_up_required');
    if (stepUp !== null && deps.consentKey === null) return refused('consent_unavailable');

    const ref = refOf(row);
    const described = await deps.plane.describe({ ref });
    if (!described.ok) return refused(described.reason === 'plane_unavailable' || described.reason === 'store_unavailable' ? 'plane_unavailable' : 'account_unavailable');
    if (described.revoked) return refused('account_unavailable');
    // Past both sides' versions: a rebind whose response was lost is never re-applied over itself.
    const policyVersion = Math.max(row.policyVersion, described.policyVersion) + 1;
    const { scope, bindings } = planeBindingsFor({
      row: { ...row, allowedOrigins: [...next.allowedOrigins], approvalPolicy: next.approvalPolicy, policyVersion },
      boundAgentPageIds,
      hash: deps.hash,
    });
    const consent =
      stepUp === null || deps.consentKey === null
        ? null
        : mintOwnerConsent({
            consentId: newId() as ConsentId,
            consentingUserId: actor.userId as UserId,
            stepUpChallengeId: stepUp.challengeId,
            ref: ref as never,
            bindings,
            consenters: described.consenters,
            issuedAt: deps.now(),
            sign: deps.consentKey.sign,
            hash: deps.hash,
          });
    // A website login's saved sign-ins were captured under its current sites, approvals and attachments: they are
    // signed out NOW — every check has passed, nothing is applied yet. A change that then fails leaves the old terms
    // with nobody signed in under them; a sign-out that fails applies nothing (slice 4c, review #3054).
    if (row.kind === 'password') await sessions.revokeSessionsOfLogin({ loginAccountId: row.id, endLiveSignIns: true });
    const rebound = await deps.plane.rebind({
      ref,
      expectedVersion: described.policyVersion,
      bindings: bindings as unknown as Record<string, unknown>,
      scope: scope as unknown as Record<string, unknown>,
      consenters: described.consenters as PlanePutBody['consenters'],
      consent: consent as never,
    });
    if (rebound.ok) return { ok: true, policyVersion };
    switch (rebound.reason) {
      case 'consent_required':
        return refused(stepUp === null ? 'step_up_required' : 'not_a_consenter');
      case 'consent_invalid':
        return refused('not_a_consenter');
      case 'version_conflict':
        return refused('conflict');
      case 'revoked':
      case 'not_found':
        return refused('account_unavailable');
      case 'immutable_binding_changed':
      case 'identity_refused':
        return refused('store_refused');
      default:
        return refused('plane_unavailable');
    }
  }

  /** Record a landed rebind on the row (CAS from the version the edit started at). */
  async function recordScope(row: AgentAccountRecord, next: { readonly allowedOrigins: readonly string[]; readonly approvalPolicy: AccountApprovalPolicy | null }, policyVersion: number): Promise<AgentAccountRecord | null> {
    return deps.accounts.updateScope({ id: row.id, expectedPolicyVersion: row.policyVersion, nextPolicyVersion: policyVersion, allowedOrigins: next.allowedOrigins, approvalPolicy: next.approvalPolicy, at: deps.now() });
  }

  const providerOriginsMap: Readonly<Record<string, readonly string[]>> = deps.providerOrigins ?? { google: GOOGLE_ORIGINS };
  const providerOriginsOf = (row: AgentAccountRecord) => (row.providerSlug === null ? null : (providerOriginsMap[row.providerSlug] ?? []));

  /** Run one account change under the account's lock, re-reading the row inside it. */
  async function serialized(accountId: string, actor: AccessActor, change: (row: AgentAccountRecord) => Promise<AccountChangeResult>): Promise<AccountChangeResult> {
    const locked = await deps.lockAccount(accountId, async () => {
      const row = await changeable(accountId, actor);
      return row === null ? refused('account_unavailable') : change(row);
    });
    return locked.acquired ? locked.result : refused('conflict');
  }

  const unchangedScope = (row: AgentAccountRecord) => ({ allowedOrigins: row.allowedOrigins, approvalPolicy: (row.approvalPolicy ?? null) as AccountApprovalPolicy | null });

  /** The owner reference, when the actor may create an account for it. */
  async function creatableOwner(actor: AccessActor, owner: AccountOwnerTarget): Promise<{ readonly ok: true; readonly ownerRef: AccountOwnerRef } | { readonly ok: false; readonly reason: 'forbidden' | 'owner_not_found' }> {
    const ownerRef = await ownerRefFor(owner, actor.userId as UserId);
    if (ownerRef === null) return { ok: false, reason: 'owner_not_found' };
    if (ownerRef.kind === 'agent_page' && await deps.facts.findImago({ pageId: ownerRef.agentPageId })) return { ok: false, reason: 'forbidden' };
    const role = ownerRef.kind === 'agent_page' ? await deps.facts.driveRole({ driveId: ownerRef.driveId, actor }) : null;
    return decideAccountCreatePermission({ owner: ownerRef, actorUserId: actor.userId as UserId, humanDriveRole: role }) ? { ok: true, ownerRef } : { ok: false, reason: 'forbidden' };
  }

  async function legacyGoogleRecovery(actor: AccessActor, accountId: string) {
    const row = await deps.accounts.find(accountId);
    if (row?.ownerKind !== 'agent_page' || row.ownerAgentPageId === null || row.providerSlug !== 'google' ||
        row.kind !== 'oauth2' || row.status !== 'needs_reauth' || row.credentialVersion < 1) return { ok: false, reason: 'forbidden' } as const;
    const imago = await deps.facts.findImago({ pageId: row.ownerAgentPageId });
    if (imago?.userId !== actor.userId || !(await accessOf(row, actor)).manage) return { ok: false, reason: 'forbidden' } as const;
    const ref = { tenantId: row.tenantId, accountId: row.id, kind: 'oauth2' } as const;
    const current = await deps.plane.describe({ ref, includeOAuthScopes: true });
    if (!current.ok) return { ok: false, reason: 'plane_unavailable' } as const;
    if (current.revoked || current.consenters.kind !== 'pinned' || !current.consenters.userIds.some((userId) => userId === actor.userId) ||
        current.policyVersion !== row.policyVersion || !current.oauth ||
        current.oauth.version < row.credentialVersion) return { ok: false, reason: 'store_refused' } as const;
    if (!current.oauth.hasGoogleIdentity) return { ok: false, reason: 'legacy_identity_unavailable' } as const;
    const allowedScopes = new Set<string>(Object.values(GOOGLE_SERVICES).map(({ scope }) => scope));
    const serviceScopes = current.oauth.scopes.filter((scope) => allowedScopes.has(scope));
    if (serviceScopes.length === 0 || current.oauth.scopes.some((scope) =>
      !allowedScopes.has(scope) && scope !== 'openid' && scope !== 'email' && scope !== 'https://www.googleapis.com/auth/userinfo.email',
    )) return { ok: false, reason: 'store_refused' } as const;
    const consenters: PlanePutBody['consenters'] = { kind: 'pinned', userIds: [...current.consenters.userIds] };
    return {
      ok: true, row, ref, version: current.oauth.version,
      requestedScopes: [...GOOGLE_IDENTITY_SCOPES, ...serviceScopes],
      consenters,
    } as const;
  }

  /** The person's active, provisioned model keys (normally one; more only between a set and the old key's revoke). */
  async function activeModelKeys(userId: string): Promise<readonly AgentAccountRecord[]> {
    const rows = await deps.accounts.listForUserWithProvider({ userId, providerSlug: MODEL_KEY_PROVIDER_SLUG });
    return rows
      .filter((row) => isModelKeyAccount(row) && row.ownerKind === 'user' && row.status === 'active' && row.credentialVersion > 0)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * Every active model-key row of the person, ready or not. Read only under `lockModelKey`, where a row still at
   * credentialVersion 0 cannot belong to a save in progress: it is one a crashed save stranded, and is retired too.
   */
  async function modelKeyRows(userId: string): Promise<readonly AgentAccountRecord[]> {
    const rows = await deps.accounts.listForUserWithProvider({ userId, providerSlug: MODEL_KEY_PROVIDER_SLUG });
    return rows.filter((row) => isModelKeyAccount(row) && row.ownerKind === 'user' && row.status === 'active');
  }

  /**
   * Saves and removals of one person's model key run one at a time across every web replica: the same
   * session-level advisory try-lock as an account change (`lockAccount`), on a per-user key, held across the
   * plane calls. Without it a removal that ran while a save was between its insert (credentialVersion 0) and
   * its activation retired nothing and reported success, then the save activated the removed key; two saves
   * could each leave a key active. A change that finds the lock held is `conflict` and changes nothing; one whose
   * lock connection failed (nobody holds the lock) is `plane_unavailable`, never `conflict`.
   */
  async function lockModelKey(userId: string, fn: (lockLost?: AbortSignal) => Promise<ModelKeyStepResult>): Promise<ModelKeyStepResult> {
    const locked = await deps.lockAccount(modelKeyLockKey(userId), fn);
    if (locked.acquired) return locked.result;
    return locked.reason === 'unavailable' ? { ok: false, reason: 'plane_unavailable', cause: 'lock_connection_failed' } : { ok: false, reason: 'conflict', cause: 'lock_busy' };
  }

  /**
   * The key check, bounded: OpenRouter (or the plane) not answering within the check timeout, or the lock lost, ends
   * it as unanswered (`null`) and cuts the call; the save then keeps the key unverified rather than holding the lock.
   */
  async function checkModelKey(userId: UserId, accountId: string, lockLost?: AbortSignal): Promise<number | null> {
    const signal = AbortSignal.any([AbortSignal.timeout(deps.modelKeyCheckTimeoutMs ?? MODEL_KEY_CHECK_TIMEOUT_MS), ...(lockLost === undefined ? [] : [lockLost])]);
    const running = inference({ caller: { userId, sessionId: null, conversationId: `model-key-check-${accountId}` as ConversationId, runId: newId() as RunId }, body: '', call: 'key_info', signal });
    const ended = new Promise<null>((done) => {
      if (signal.aborted) done(null);
      signal.addEventListener('abort', () => done(null), { once: true });
    });
    const checked = await Promise.race([running, ended]);
    // An answer that arrives after the timeout is not read; its body is released.
    if (checked === null) {
      void running.then((late) => (late.ok ? late.response.body?.cancel() : undefined)).catch(() => undefined);
      return null;
    }
    if (checked.ok) await checked.response.body?.cancel().catch(() => undefined);
    return checked.ok ? checked.response.status : null;
  }

  /** Report a refusal's cause, then hand back the result as callers see it (without the cause). */
  function settled(operation: 'set' | 'remove', userId: string, result: ModelKeyStepResult): ModelKeyChangeResult {
    if (result.ok || !('cause' in result)) return result;
    try {
      deps.reportModelKeyFailure?.({ operation, userId, reason: result.reason, cause: result.cause });
    } catch {
      // A logger that throws never changes the answer.
    }
    return { ok: false, reason: result.reason };
  }

  async function retire(row: AgentAccountRecord): Promise<boolean> {
    const ref = refOf(row);
    const done = row.credentialVersion === 0 ? await deps.plane.delete({ ref }) : await deps.plane.revoke({ ref });
    if (!done.ok && done.reason !== 'not_found') return false;
    // A key stranded before activation (its save crashed after sending the put) keeps its cleanup ref: that put may
    // still be running at the plane and land after this delete. The sweep deletes again past the grace period, when no
    // write can still land, and only then clears the ref.
    return (await deps.accounts.markRevoked({ id: row.id, at: deps.now() })) !== null;
  }

  /** One model call (or the key check) on the person's own key: see `AccountAuthority.requestInference`. */
  async function inference({ caller, body, call = 'chat', signal }: Parameters<AccountAuthority['requestInference']>[0]): ReturnType<AccountAuthority['requestInference']> {
    const now = deps.now();
    const [row] = await activeModelKeys(caller.userId);
    if (row === undefined) return { ok: false, reason: 'no_model_key' };
    const delegation: DelegationFact =
      caller.sessionId !== null ? { kind: 'none' } : ((await deps.accounts.activeDelegation({ accountId: row.id, agentPageId: null, delegatedByUserId: caller.userId, now })) ?? { kind: 'none' });
    const counted = await deps.plane.usage({ ref: refOf(row) });
    const usage: UsageCounters = counted.ok ? { usesThisHour: counted.usesThisHour, bytesOutThisHour: counted.bytesOutThisHour, concurrent: counted.concurrent } : ZERO_USAGE;
    const verdict = authorizeInference({
      caller: {
        actorUserId: caller.userId,
        actingHumanUserId: caller.userId,
        sessionId: caller.sessionId,
        conversationId: caller.conversationId,
        runId: caller.runId,
        // The key is the person's own and pays for their calls; a drive-scoped token limits drive access, not whose key runs.
        callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
      },
      account: row,
      facts: { humanDriveRole: null, agentPagePermission: 'none', agentBoundToAccount: false, boundAgentPageIds: [], delegation, ceilingAdmitsAccount: true },
      body,
      call,
      sha256: deps.sha256,
      approvals: [],
      usage,
      presenter: { keyId: deps.presenterKeyId, channel: 'inference-executor' },
      now,
      grantId: newId() as GrantId,
      nonce: newId() as Nonce,
      ttlMs: GRANT_TTL_MS,
      hash: deps.hash,
    });
    if (!verdict.ok) {
      if (verdict.reason === 'limits_exceeded') return { ok: false, reason: 'limits_exceeded' };
      if (verdict.reason === 'request_refused') return { ok: false, reason: 'request_refused' };
      // Anything else (no delegation, a policy that no longer covers it) means the key cannot be used as stored.
      return { ok: false, reason: 'no_model_key' };
    }
    const signature = signGrant({ grant: verdict.grant, key: deps.authorityKey });
    const started = await deps.plane.inferStream(
      { grant: verdict.grant, signature, body, call, run: { human: verdict.grant.human, agentPageId: null, conversationId: verdict.grant.conversationId, runId: verdict.grant.runId } },
      { signal },
    );
    return started.ok ? started : { ok: false, reason: started.reason };
  }

  /**
   * A key a save gives up on (it lost its lock, OpenRouter rejected it, or the plane's answer to its write was
   * uncertain) never becomes the person's key: its material is deleted from the vault and its row removed. Its cleanup
   * ref (`model_key_cleanup_refs`, no foreign key) is cleared only when that delete succeeded AND the write had
   * committed. A write the plane never confirmed may still be in flight (a put that timed out on this side), and
   * could land after this delete, so its ref stays: past the grace period, when no put can still be running, the
   * plane's abandoned-model-key sweep deletes again and clears it. A delete that failed keeps (or re-records) the ref
   * either way. The sweep erases from the ref whether or not the plane holds metadata, and after the person is gone.
   */
  async function abandonModelKey(row: AgentAccountRecord, result: ModelKeyStepResult, { committed }: { readonly committed: boolean }): Promise<ModelKeyStepResult> {
    const deleted = await deps.plane.delete({ ref: refOf(row) }).catch(() => null);
    const gone = deleted !== null && (deleted.ok || deleted.reason === 'not_found');
    if (gone && committed) await deps.modelKeyCleanup.clear(row.id).catch(() => undefined);
    else await deps.modelKeyCleanup.record(refOf(row)).catch(() => undefined);
    await deps.accounts.remove(row.id);
    return result;
  }

  /** `setModelKey` under the person's model-key lock: store, activate and check the new key, then retire the ones it supersedes. */
  async function storeModelKey(userId: UserId, apiKey: string, lockLost?: AbortSignal): Promise<ModelKeyStepResult> {
    const previous = await modelKeyRows(userId);
    const ownerRef: AccountOwnerRef = { kind: 'user', userId };
    const tenantId = deriveTenantId({ owner: ownerRef });
    const row = await deps.accounts.insert({
      draft: { kind: 'api_key', name: MODEL_KEY_ACCOUNT_NAME, allowedOrigins: [INFERENCE_ORIGIN], acknowledgment: 'dedicated_agent_account', providerSlug: MODEL_KEY_PROVIDER_SLUG },
      owner: ownerRef,
      tenantId,
      approvalPolicy: modelKeyApprovalPolicy({ approver: userId }),
    });
    // Exclusion already gone (the lock's connection died before the key was written): store nothing.
    if (lockLost?.aborted) {
      await deps.accounts.remove(row.id);
      return { ok: false, reason: 'conflict', cause: 'lock_lost' };
    }
    const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: deps.hash });
    // The cleanup ref goes down as the LAST step before the vault write is sent, and has no foreign key: whatever this
    // write leaves in the vault can be found and erased from it, even if the write is never confirmed and the person
    // is deleted meanwhile. Recorded (or refreshed) here rather than earlier, its time is when the write was sent, so a
    // save that stalled before sending cannot age its own ref past the sweep's grace period. Without it, nothing is
    // written.
    const recorded = await deps.modelKeyCleanup.record(refOf(row)).then(() => true, () => false);
    if (!recorded) {
      await deps.accounts.remove(row.id);
      return { ok: false, reason: 'plane_unavailable', cause: 'cleanup_ref_not_recorded' };
    }
    // The plane's sweep acts on a cleanup ref only while it holds this person's lock. Lost before the write is sent,
    // the sweep may already be acting on this ref, so the write is never sent.
    if (lockLost?.aborted) {
      await deps.modelKeyCleanup.clear(row.id).catch(() => undefined);
      await deps.accounts.remove(row.id);
      return { ok: false, reason: 'conflict', cause: 'lock_lost' };
    }
    const put = await deps.plane.put({
      ref: { tenantId, accountId: row.id, kind: 'api_key' },
      material: { kind: 'api_key', material: { value: apiKey, placement: MODEL_KEY_PLACEMENT } },
      bindings: bindings as unknown as Record<string, unknown>,
      scope: scope as unknown as Record<string, unknown>,
      consenters: { kind: 'owner' },
      // The plane admits this first write only while its cleanup ref is open (not fenced by the sweep), under the writer
      // lock the sweep's delete takes: however late it arrives, it never lands after that delete.
      fence: 'model_key_cleanup_ref',
    });
    // Fenced: the sweep has taken this ref over (it deletes, then clears it) and nothing was written.
    if (!put.ok && put.reason === 'fenced') {
      await deps.accounts.remove(row.id);
      return { ok: false, reason: 'conflict', cause: 'put:fenced' };
    }
    if (!put.ok) {
      // Only a definite refusal stored nothing. An uncertain one may have: the key is abandoned, so whatever reached
      // the vault is deleted now or, from its cleanup ref, by the plane's sweep.
      const definite = put.reason === 'kind_mismatch' || put.reason === 'consenters_invalid' || put.reason === 'identity_refused' || put.reason === 'version_conflict';
      if (!definite) return abandonModelKey(row, { ok: false, reason: 'plane_unavailable', cause: `put:${put.reason}` }, { committed: false });
      await deps.modelKeyCleanup.clear(row.id).catch(() => undefined);
      await deps.accounts.remove(row.id);
      return { ok: false, reason: 'store_refused', cause: `put:${put.reason}` };
    }
    // Committed: the plane's own metadata references the material now (its orphan sweep erases it once the row is
    // gone), so the cleanup ref is no longer needed. One left behind is dropped by the sweep once the key is active.
    await deps.modelKeyCleanup.clear(row.id).catch(() => undefined);
    // Exclusion is gone (the lock's connection died while the key was being stored): a removal may have run since, so
    // the key is never activated, and the person saves again.
    if (lockLost?.aborted) return abandonModelKey(row, { ok: false, reason: 'conflict', cause: 'lock_lost' }, { committed: true });
    await deps.accounts.setCredentialVersion({ id: row.id, version: put.version });
    // The person's standing consent for their unattended runs (workflows, crons, agent-to-agent): model calls only, on OpenRouter only.
    await deps.accounts.insertDelegation({ accountId: row.id, agentPageId: null, delegatedByUserId: userId, scope: MODEL_KEY_SCOPE, expiresAt: deps.now() + MODEL_KEY_DELEGATION_TTL_MS });
    const stored = await deps.accounts.find(row.id);
    if (stored === null) return { ok: false, reason: 'store_refused', cause: 'row_missing_after_put' };
    // Check the key with OpenRouter through the plane (GET /api/v1/key: free, read-only), BEFORE the previous key
    // is retired, so a mistyped key never replaces a working one.
    const status = await checkModelKey(userId, row.id, lockLost);
    if (status === 401 || status === 403) {
      // A key OpenRouter refused never becomes the person's key: it is abandoned (deleted now, or by the orphan sweep).
      return abandonModelKey(stored, { ok: false, reason: 'key_rejected', cause: `key_check:${status}` }, { committed: true });
    }
    // Exclusion lost during the check (the key check is a network call): a removal may have run meanwhile, so the new
    // key does not stay active. It is revoked, and the person saves again.
    if (lockLost?.aborted) return abandonModelKey(stored, { ok: false, reason: 'conflict', cause: 'lock_lost' }, { committed: true });
    // A previous key that could not be revoked stays active, so the next save or removal retries it; the result
    // says so rather than reporting a clean replacement.
    let allRetired = true;
    for (const old of previous) if (!(await retire(old))) allRetired = false;
    const account = toSafeAccount({ row: stored });
    const verified = status !== null && status >= 200 && status < 300;
    return allRetired ? { ok: true, account, verified } : { ok: false, reason: 'previous_key_active', account, verified };
  }

  return {
    async getModelKey({ actor }) {
      const [newest] = await activeModelKeys(actor.userId);
      return newest === undefined ? null : toSafeAccount({ row: newest });
    },

    async setModelKey({ actor, apiKey }) {
      const input = decideModelKeyInput({ apiKey });
      if (!input.ok) return input;
      const userId = actor.userId as UserId;
      return settled('set', userId, await lockModelKey(userId, (lockLost) => storeModelKey(userId, input.apiKey, lockLost)));
    },

    async removeModelKey({ actor }) {
      const removed = await lockModelKey(actor.userId, async (lockLost): Promise<ModelKeyStepResult> => {
        for (const row of await modelKeyRows(actor.userId)) {
          if (!(await retire(row))) return { ok: false, reason: 'plane_unavailable', cause: 'retire_failed' };
        }
        // Exclusion lost while removing: a save may have stored a key since this read, so success cannot be claimed.
        return lockLost?.aborted ? { ok: false, reason: 'conflict', cause: 'lock_lost' } : { ok: true, account: null };
      });
      return settled('remove', actor.userId, removed);
    },

    requestInference: (input) => inference(input),

    async createAccount({ actor, owner, input }) {
      const actorUserId = actor.userId as UserId;
      const ownerRef = await ownerRefFor(owner, actorUserId);
      if (ownerRef === null) return { ok: false, reason: 'owner_not_found' };
      const role = ownerRef.kind === 'agent_page' ? await deps.facts.driveRole({ driveId: ownerRef.driveId, actor }) : null;
      if (!decideAccountCreatePermission({ owner: ownerRef, actorUserId, humanDriveRole: role })) return { ok: false, reason: 'forbidden' };

      const verdict = decideAccountCreation({ ...input, kind: input.kind ?? 'api_key', approver: actorUserId });
      if (!verdict.ok) return verdict;

      const tenantId = deriveTenantId({ owner: ownerRef });
      const row = await deps.accounts.insert({ draft: verdict.draft, owner: ownerRef, tenantId, approvalPolicy: verdict.draft.approvalPolicy });
      const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: deps.hash });
      const consenters: PlanePutBody['consenters'] = ownerRef.kind === 'user' ? { kind: 'owner' } : { kind: 'pinned', userIds: [...(await deps.facts.driveConsenters(ownerRef.driveId))] };

      const put = await deps.plane.put({
        ref: { tenantId, accountId: row.id, kind: verdict.draft.kind },
        material:
          verdict.draft.kind === 'bearer'
            ? { kind: 'bearer', material: { token: input.apiKey, expiresAt: null } }
            : { kind: 'api_key', material: { value: input.apiKey, placement: verdict.draft.placement } },
        bindings: bindings as unknown as Record<string, unknown>,
        scope: scope as unknown as Record<string, unknown>,
        consenters,
      });
      if (!put.ok) {
        // A definite refusal stored nothing, so the row goes. Any uncertain failure (the plane was unreachable
        // or timed out, the write could not be verified) may have left material in the vault: the row STAYS at
        // credentialVersion 0 — listed as not ready, unusable, revocable — so nothing is orphaned (review MED-2).
        const definite = put.reason === 'kind_mismatch' || put.reason === 'consenters_invalid' || put.reason === 'identity_refused' || put.reason === 'version_conflict';
        if (definite) await deps.accounts.remove(row.id);
        return { ok: false, reason: definite ? 'store_refused' : 'plane_unavailable' };
      }
      // Revoked while the put was in flight: what was just stored is erased (`settleFirstPut`).
      const settled = await settleFirstPut({ accounts: deps.accounts, plane: deps.plane, now: deps.now, ref: { tenantId, accountId: row.id, kind: verdict.draft.kind }, version: put.version });
      return settled.ok ? { ok: true, account: toSafeAccount({ row: settled.row }) } : settled;
    },

    async listAccounts({ actor, owner, allowedDriveIds = [] }) {
      const actorUserId = actor.userId as UserId;
      // Saved sign-ins are never listed as accounts: they show on their login as "Signed in until …" (the viewer's own).
      // A model key is never an agent's tool, so it is never listed either (ADR 0009).
      const withinCeiling = (row: AgentAccountRecord) => isDriveWithinCredentialScope(allowedDriveIds, row.ownerDriveId) && !isSavedSessionRow(row) && !isModelKeyAccount(row);
      if (owner.kind === 'user') return listSafeAccounts((await deps.accounts.listForUser(actorUserId)).filter(withinCeiling), actor, owner);
      if (owner.kind === 'imago') {
        const imago = await deps.facts.findImago({ pageId: owner.agentPageId });
        if (imago?.userId !== actor.userId || !isDriveWithinCredentialScope(allowedDriveIds, imago.driveId)) return null;
        const pagePermission = await deps.facts.pagePermission({ actor, pageId: imago.pageId });
        if (pagePermission === 'none') return null;
        const [personal, legacy] = await Promise.all([
          deps.accounts.listForUser(actorUserId),
          pagePermission === 'edit' ? deps.accounts.listForAgentPage(imago.pageId) : [],
        ]);
        const ownedHere = legacy.filter((row) => row.ownerDriveId === imago.driveId);
        const candidates = [...personal, ...ownedHere].filter((row) => withinCeiling(row) && row.status === 'active' && row.credentialVersion > 0);
        const eligible = (await Promise.all(candidates.map(async (row) =>
          row.ownerKind === 'user' || (await accessOf(row, actor)).use ? row : null,
        ))).filter((row) => row !== null);
        return listSafeAccounts(eligible, actor, owner);
      }
      // Decided from the caller's standing on the page BEFORE any row is read, so a refusal says nothing about
      // whether the page has accounts (review LOW-2).
      const driveId = await deps.facts.pageDrive(owner.agentPageId);
      if (driveId === null) return null;
      const humanDriveRole = await deps.facts.driveRole({ driveId, actor });
      const pagePermission = await deps.facts.pagePermission({ actor, pageId: owner.agentPageId });
      if (!decideAccountListView({ humanDriveRole, pagePermission })) return null;
      // An account minted in the page's previous drive stays bound to that drive (its tenant is immutable): not listed here.
      const owned = (await deps.accounts.listForAgentPage(owner.agentPageId)).filter((row) => row.ownerDriveId === driveId && withinCeiling(row));
      // The viewer's OWN accounts attached to this agent — never anyone else's (a binding does not share an account).
      const attached = (await deps.accounts.listBoundForUserOnPage({ agentPageId: owner.agentPageId, userId: actorUserId })).filter(withinCeiling);
      return listSafeAccounts([...owned, ...attached], actor, owner);
    },

    async listManagedImagoAccounts({ actor }) {
      const imago = await deps.facts.findImago({ userId: actor.userId });
      if (imago === null) return null;
      const rows = (await deps.accounts.listForAgentPage(imago.pageId)).filter((row) => !isSavedSessionRow(row) && !isModelKeyAccount(row));
      const manageable = (await Promise.all(rows.map(async (row) => (await accessOf(row, actor)).manage ? row : null))).filter((row) => row !== null);
      const accounts = await listSafeAccounts(manageable, actor, { kind: 'agent_page', agentPageId: imago.pageId });
      return { pageId: imago.pageId, accounts };
    },

    saveBrowserSession: sessions.saveBrowserSession,
    requestSessionRestore: sessions.requestSessionRestore,
    signOutSession: sessions.signOutSession,
    invalidateRestoredSession: sessions.invalidateRestoredSession,
    hasSchedulableSavedSession: sessions.hasSchedulableSavedSession,

    async updateSessionPolicy({ actor, accountId, policy, stepUp }) {
      return serialized(accountId, actor, async (row) => {
        if (row.kind !== 'password') return refused('account_unavailable');
        const verdict = decideSessionPolicyEdit({ current: sessionPolicyOf(row.sessionPolicy), next: policy });
        if (!verdict.ok) return verdict;
        if (verdict.widens && stepUp === null) return refused('step_up_required');
        // Saved sign-ins carry the terms they were saved under: any change signs everyone out. Signed out FIRST, then
        // the new terms written, all under the login's change lock: a revocation that fails leaves the old terms and
        // nobody signed in under them; a save racing this waits for the lock and finds its terms changed.
        await sessions.revokeSessionsOfLogin({ loginAccountId: row.id, endLiveSignIns: true });
        // Stored with who set it: a standing approval it leads to is theirs (review L2). Only a stepped-up (widening)
        // change makes its editor the approver; a narrowing edit needs no passkey, so it keeps whoever stepped up last.
        const setByUserId = verdict.widens ? actor.userId : sessionPolicySetterOf(row.sessionPolicy);
        await deps.accounts.setSessionPolicy({ id: row.id, policy: storedSessionPolicy({ policy: verdict.policy, setByUserId }), at: deps.now() });
        const updated = await deps.accounts.find(row.id);
        return { ok: true, settings: await settingsOf(updated ?? row) };
      });
    },

    async revokeAccount({ actor, accountId }) {
      // A saved sign-in is never revoked as an account (review L3): that path broker-denies without erasing. It ends by
      // signing out of its login, which erases it.
      const target = await deps.accounts.find(accountId);
      if (target !== null && isSavedSessionRow(target)) return { ok: false, reason: 'account_unavailable' };
      // A website login's saved sign-ins and the live browsers signed in with it end FIRST, as for every other change to
      // a login: nothing stays signed in once the login is gone, even if the revoke itself then fails.
      if (target !== null && target.kind === 'password' && (await accessOf(target, actor)).manage) await sessions.revokeSessionsOfLogin({ loginAccountId: target.id, endLiveSignIns: true });
      const result = await revokeOne({ actor, accountId });
      // …and any saved while the revoke ran (unusable already: a restore needs a live login).
      if (result.ok && result.account.kind === 'password') await sessions.revokeSessionsOfLogin({ loginAccountId: result.account.id });
      return result;
    },

    async requestOperation({ actor, caller: runCaller, accountId, request }) {
      // The human's standing is read through THEIR credential; any other actor is refused outright.
      if (actor.userId !== runCaller.actingHumanUserId) return { ok: false, reason: 'refused' };
      const now = deps.now();
      const row = await deps.accounts.find(accountId);
      const caller = await resolveRunCaller(runCaller, row);
      if (caller === null) return { ok: false, reason: 'refused' };
      const humanDriveRole = row?.ownerDriveId ? await deps.facts.driveRole({ driveId: row.ownerDriveId, actor }) : null;
      const agentPagePermission = caller.agentPageId === null ? 'none' : await deps.facts.pagePermission({ actor, pageId: caller.agentPageId });
      const boundAgentPageIds = row === null ? [] : await deps.accounts.boundAgentPageIds(row.id);
      // An unattended run is admitted only by a delegation from THIS human for THIS account on THIS agent page.
      const delegation: DelegationFact =
        row === null || caller.sessionId !== null
          ? { kind: 'none' }
          : ((await deps.accounts.activeDelegation({ accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: caller.actingHumanUserId, now })) ?? { kind: 'none' });
      // The policy window's real counters, so a cap refuses here with its reason; the plane re-checks and reserves.
      const counted = row === null || row.approvalPolicy === null ? null : await deps.plane.usage({ ref: refOf(row) });
      const usage: UsageCounters = counted !== null && counted.ok ? { usesThisHour: counted.usesThisHour, bytesOutThisHour: counted.bytesOutThisHour, concurrent: counted.concurrent } : ZERO_USAGE;
      const verdict = authorize({
        caller,
        account: row,
        facts: {
          humanDriveRole,
          agentPagePermission,
          agentBoundToAccount: caller.agentPageId !== null && boundAgentPageIds.includes(caller.agentPageId),
          boundAgentPageIds,
          delegation,
          ceilingAdmitsAccount: isDriveWithinCredentialScope(caller.callerCeiling.allowedDriveIds, row?.ownerDriveId ?? null),
        },
        request,
        registry: deps.registry,
        approvals: row === null ? [] : await deps.accounts.openApprovals({ accountId: row.id, now }),
        usage,
        presenter: { keyId: deps.presenterKeyId, channel: 'http-executor' },
        now,
        grantId: newId() as GrantId,
        nonce: newId() as Nonce,
        ttlMs: GRANT_TTL_MS,
        hash: deps.hash,
      });
      const requestSubject = (subject: ApprovalSubject): ApprovalSubject => ({
        ...subject,
        account: row?.name,
        body: renderApprovalBody({ body: request.body, headers: request.headers }),
        mail: renderApprovalMail({ method: request.method, origin: subject.origin, path: subject.path, headers: request.headers, body: request.body }),
      });
      if (!verdict.ok) return verdict.reason === 'approval_required' ? { ...verdict, subject: requestSubject(verdict.subject) } : verdict;

      if (verdict.approvalToConsume !== null) {
        // The approval is spent BY this grant (ADR 0004 §4.3): the verifier accepts it only for this grantId.
        const consumed = await deps.accounts.consumeApproval({ approvalId: verdict.approvalToConsume, grantId: verdict.grant.grantId, now });
        if (!consumed) return { ok: false, reason: 'approval_required', digest: verdict.grant.requestDigest, subject: requestSubject(renderApprovalSubject({ canonical: verdict.canonical })), stepUp: verdict.approvalStepUp };
      }

      const signature = signGrant({ grant: verdict.grant, key: deps.authorityKey });
      const executed = await deps.plane.execute({
        grant: verdict.grant,
        signature,
        request: { method: request.method, url: request.url, headers: { ...request.headers }, bodyBase64: Buffer.from(request.body).toString('base64') },
        run: { human: verdict.grant.human, agentPageId: verdict.grant.agentPageId, conversationId: verdict.grant.conversationId, runId: verdict.grant.runId },
      });
      return executed;
    },

    async approveRequest({ actor, sessionId, accountId, requestDigest, stepUp = null }) {
      const actorUserId = actor.userId as UserId;
      const row = await deps.accounts.find(accountId);
      if (row === null || !(await accessOf(row, actor)).use) return { ok: false, reason: 'account_unavailable' };
      // A saved sign-in is one person's: only they approve its reuse.
      if (isSavedSessionRow(row) && row.sessionUserId !== actorUserId) return { ok: false, reason: 'account_unavailable' };
      const now = deps.now();
      const approval = await deps.accounts.recordApproval({ accountId: row.id, requestDigest: requestDigest as RequestDigest, approvedByUserId: actorUserId, approvedViaSessionId: sessionId, stepUpChallengeId: stepUp?.challengeId ?? null, now, expiresAt: now + APPROVAL_TTL_MS });
      return { ok: true, ...approval };
    },

    async probeSshHost({ actor, owner, host, port }) {
      const allowed = await creatableOwner(actor, owner);
      if (!allowed.ok) return allowed;
      const target = normalizeSshTarget({ host, port });
      if (!target.ok) return target;
      const probed = await deps.plane.sshHostKey({ host: target.host, port: target.port });
      return probed.ok ? { ok: true, target: target.target, fingerprint: probed.fingerprint, algorithm: probed.algorithm } : probed;
    },

    async createSshAccount({ actor, owner, input }) {
      const allowed = await creatableOwner(actor, owner);
      if (!allowed.ok) return allowed;
      const verdict = decideSshAccount({ input, approver: actor.userId as UserId });
      if (!verdict.ok) return verdict;
      const { ownerRef } = allowed;
      const tenantId = deriveTenantId({ owner: ownerRef });
      const row = await deps.accounts.insert({ draft: verdict.draft, owner: ownerRef, tenantId, approvalPolicy: verdict.draft.approvalPolicy });
      const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: deps.hash });
      const consenters: PlanePutBody['consenters'] = ownerRef.kind === 'user' ? { kind: 'owner' } : { kind: 'pinned', userIds: [...(await deps.facts.driveConsenters(ownerRef.driveId))] };
      const enrolled = await deps.plane.sshEnroll({
        ref: { tenantId, accountId: row.id, kind: 'ssh_key' },
        username: verdict.draft.username,
        hostKeySha256: verdict.draft.hostKeySha256,
        bindings: bindings as unknown as Record<string, unknown>,
        scope: scope as unknown as Record<string, unknown>,
        consenters,
      });
      if (!enrolled.ok) {
        const definite = enrolled.reason === 'target_invalid' || enrolled.reason === 'kind_mismatch' || enrolled.reason === 'consenters_invalid' || enrolled.reason === 'identity_refused' || enrolled.reason === 'version_conflict';
        if (definite) await deps.accounts.remove(row.id);
        return { ok: false, reason: definite ? 'store_refused' : 'plane_unavailable' };
      }
      // The public key first: the plane never hands it out again, so an account must not become ready without it.
      await deps.accounts.setPublicKey({ id: row.id, publicKey: enrolled.publicKey });
      // Revoked while the plane generated and stored the key: the key is erased (`settleFirstPut`).
      const settled = await settleFirstPut({ accounts: deps.accounts, plane: deps.plane, now: deps.now, ref: { tenantId, accountId: row.id, kind: 'ssh_key' }, version: enrolled.version });
      return settled.ok ? { ok: true, account: toSafeAccount({ row: settled.row }), publicKey: enrolled.publicKey } : settled;
    },

    async createPasswordAccount({ actor, owner, input }) {
      const allowed = await creatableOwner(actor, owner);
      if (!allowed.ok) return allowed;
      const verdict = decidePasswordAccount({ input });
      if (!verdict.ok) return verdict;
      const { ownerRef } = allowed;
      const tenantId = deriveTenantId({ owner: ownerRef });
      const row = await deps.accounts.insert({ draft: verdict.draft, owner: ownerRef, tenantId, approvalPolicy: null });
      const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: deps.hash });
      const consenters: PlanePutBody['consenters'] = ownerRef.kind === 'user' ? { kind: 'owner' } : { kind: 'pinned', userIds: [...(await deps.facts.driveConsenters(ownerRef.driveId))] };
      const put = await deps.plane.put({
        ref: { tenantId, accountId: row.id, kind: 'password' },
        material: { kind: 'password', material: { ...verdict.material } },
        bindings: bindings as unknown as Record<string, unknown>,
        scope: scope as unknown as Record<string, unknown>,
        consenters,
      });
      if (!put.ok) {
        // As for a key: a definite refusal stored nothing (the row goes); an uncertain one keeps a not-ready, revocable row.
        const definite = put.reason === 'kind_mismatch' || put.reason === 'consenters_invalid' || put.reason === 'identity_refused' || put.reason === 'version_conflict';
        if (definite) await deps.accounts.remove(row.id);
        return { ok: false, reason: definite ? 'store_refused' : 'plane_unavailable' };
      }
      // Revoked while the put was in flight: the password is erased (`settleFirstPut`).
      const settled = await settleFirstPut({ accounts: deps.accounts, plane: deps.plane, now: deps.now, ref: { tenantId, accountId: row.id, kind: 'password' }, version: put.version });
      return settled.ok ? { ok: true, account: toSafeAccount({ row: settled.row }) } : settled;
    },

    async requestBrowserLogin({ actor, caller: runCaller, accountId, origin, prepareSeal }) {
      if (actor.userId !== runCaller.actingHumanUserId) return { ok: false, reason: 'refused' };
      const now = deps.now();
      const row = await deps.accounts.find(accountId);
      const entitlement = await resolveRunCaller(runCaller, row);
      if (entitlement === null) return { ok: false, reason: 'refused' };
      // A shared credential can fill a login, but the approval and any saved sign-in belong to this assistant.
      const caller = runCaller;
      const humanDriveRole = row?.ownerDriveId ? await deps.facts.driveRole({ driveId: row.ownerDriveId, actor }) : null;
      const agentPagePermission = caller.agentPageId === null ? 'none' : await deps.facts.pagePermission({ actor, pageId: caller.agentPageId });
      const boundAgentPageIds = row === null ? [] : await deps.accounts.boundAgentPageIds(row.id);
      const delegation: DelegationFact =
        row === null || caller.sessionId !== null
          ? { kind: 'none' }
          : ((await deps.accounts.activeDelegation({ accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: caller.actingHumanUserId, now })) ?? { kind: 'none' });
      const verdict = authorizeBrowserLogin({
        caller,
        account: row,
        facts: {
          humanDriveRole,
          agentPagePermission,
          agentBoundToAccount: caller.agentPageId !== null && (boundAgentPageIds.includes(caller.agentPageId) || entitlement.agentPageId === null),
          boundAgentPageIds,
          delegation,
          ceilingAdmitsAccount: isDriveWithinCredentialScope(caller.callerCeiling.allowedDriveIds, row?.ownerDriveId ?? null),
        },
        origin,
        sha256: deps.sha256,
        // A login is privilege: never a standing policy, so the usage counters never decide it.
        approvals: row === null ? [] : await deps.accounts.openApprovals({ accountId: row.id, now }),
        usage: ZERO_USAGE,
        presenter: { keyId: deps.presenterKeyId, channel: 'browser-worker' },
        now,
        grantId: newId() as GrantId,
        nonce: newId() as Nonce,
        ttlMs: GRANT_TTL_MS,
        hash: deps.hash,
      });
      const loginSubject = (subject: ApprovalSubject): ApprovalSubject => {
        const site = subject.origin.replace(/^https:\/\//, '').replace(/:443$/, '');
        const username = row?.loginName ?? null;
        return { ...subject, account: row?.name, headline: username === null ? `Log in to ${site}` : `Log in to ${site} as ${username}`, login: { site, username } };
      };
      if (!verdict.ok) return verdict.reason === 'approval_required' ? { ...verdict, subject: loginSubject(verdict.subject) } : verdict;
      // The browser's one-time key BEFORE the approval is spent: a browser that cannot take a login costs no approval.
      const sealTo = await prepareSeal().catch(() => null);
      if (sealTo === null) return { ok: false, reason: 'browser_unavailable' };
      if (verdict.approvalToConsume !== null) {
        // Judged at the time it is spent, after the browser's wait: an approval that lapsed meanwhile asks again.
        const consumed = await deps.accounts.consumeApproval({ approvalId: verdict.approvalToConsume, grantId: verdict.grant.grantId, now: deps.now() });
        if (!consumed) return { ok: false, reason: 'approval_required', digest: verdict.grant.requestDigest, subject: loginSubject(renderApprovalSubject({ canonical: verdict.canonical })), stepUp: verdict.approvalStepUp };
      }
      const signature = signGrant({ grant: verdict.grant, key: deps.authorityKey });
      const sealed = await deps.plane.browserFill({
        grant: verdict.grant,
        signature,
        origin: verdict.canonical.origin,
        sealTo: { fillId: sealTo.fillId, publicKey: sealTo.publicKey },
        run: { human: verdict.grant.human, agentPageId: verdict.grant.agentPageId, conversationId: verdict.grant.conversationId, runId: verdict.grant.runId },
      });
      if (!sealed.ok) return sealed;
      return { ok: true, sealed: sealed.sealed, fillId: sealTo.fillId, expiresAt: sealed.expiresAt, origin: verdict.canonical.origin };
    },

    async requestSshCommand({ actor, caller: runCaller, accountId, command, stdin }) {
      if (actor.userId !== runCaller.actingHumanUserId) return { ok: false, reason: 'refused' };
      const now = deps.now();
      const row = await deps.accounts.find(accountId);
      const caller = await resolveRunCaller(runCaller, row);
      if (caller === null) return { ok: false, reason: 'refused' };
      const humanDriveRole = row?.ownerDriveId ? await deps.facts.driveRole({ driveId: row.ownerDriveId, actor }) : null;
      const agentPagePermission = caller.agentPageId === null ? 'none' : await deps.facts.pagePermission({ actor, pageId: caller.agentPageId });
      const boundAgentPageIds = row === null ? [] : await deps.accounts.boundAgentPageIds(row.id);
      const delegation: DelegationFact =
        row === null || caller.sessionId !== null
          ? { kind: 'none' }
          : ((await deps.accounts.activeDelegation({ accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: caller.actingHumanUserId, now })) ?? { kind: 'none' });
      const counted = row === null || row.approvalPolicy === null ? null : await deps.plane.usage({ ref: refOf(row) });
      const usage: UsageCounters = counted !== null && counted.ok ? { usesThisHour: counted.usesThisHour, bytesOutThisHour: counted.bytesOutThisHour, concurrent: counted.concurrent } : ZERO_USAGE;
      const verdict = authorizeSsh({
        caller,
        account: row,
        facts: {
          humanDriveRole,
          agentPagePermission,
          agentBoundToAccount: caller.agentPageId !== null && boundAgentPageIds.includes(caller.agentPageId),
          boundAgentPageIds,
          delegation,
          ceilingAdmitsAccount: isDriveWithinCredentialScope(caller.callerCeiling.allowedDriveIds, row?.ownerDriveId ?? null),
        },
        command,
        stdin,
        sha256: deps.sha256,
        approvals: row === null ? [] : await deps.accounts.openApprovals({ accountId: row.id, now }),
        usage,
        presenter: { keyId: deps.presenterKeyId, channel: 'ssh-executor' },
        now,
        grantId: newId() as GrantId,
        nonce: newId() as Nonce,
        ttlMs: GRANT_TTL_MS,
        hash: deps.hash,
      });
      const subjectOf = (canonical: Parameters<typeof renderApprovalSubject>[0]['canonical']): ApprovalSubject => {
        const target = sshTargetOf(canonical.origin);
        return { ...renderApprovalSubject({ canonical }), account: row?.name, headline: `Run a command on ${target?.host ?? canonical.origin}${stdin.length > 0 ? ' with the input below' : ''}`, command, stdin, bodyBytes: new TextEncoder().encode(stdin).byteLength };
      };
      if (!verdict.ok) {
        if (verdict.reason !== 'approval_required') return verdict;
        const host = sshTargetOf(verdict.subject.origin)?.host ?? verdict.subject.origin;
        return { ...verdict, subject: { ...verdict.subject, account: row?.name, headline: `Run a command on ${host}${stdin.length > 0 ? ' with the input below' : ''}`, command, stdin, bodyBytes: new TextEncoder().encode(stdin).byteLength } };
      }
      if (verdict.approvalToConsume !== null) {
        const consumed = await deps.accounts.consumeApproval({ approvalId: verdict.approvalToConsume, grantId: verdict.grant.grantId, now });
        if (!consumed) return { ok: false, reason: 'approval_required', digest: verdict.grant.requestDigest, subject: subjectOf(verdict.canonical), stepUp: verdict.approvalStepUp };
      }
      const signature = signGrant({ grant: verdict.grant, key: deps.authorityKey });
      return deps.plane.sshExec({
        grant: verdict.grant,
        signature,
        command,
        stdin,
        run: { human: verdict.grant.human, agentPageId: verdict.grant.agentPageId, conversationId: verdict.grant.conversationId, runId: verdict.grant.runId },
      }) as Promise<SshCommandResult>;
    },

    async prepareOAuthEnrollment({ actor, ...target }) {
      if ('reconnectAccountId' in target) {
        const recovery = await legacyGoogleRecovery(actor, target.reconnectAccountId);
        return recovery.ok ? { ok: true, requestedScopes: recovery.requestedScopes } : recovery;
      }
      const { owner, input } = target;
      const allowed = await creatableOwner(actor, owner);
      if (!allowed.ok) return allowed;
      const verdict = decideGoogleEnrollment({ input, approver: actor.userId as UserId });
      return verdict.ok ? { ok: true, requestedScopes: verdict.draft.requestedScopes } : verdict;
    },

    async completeOAuthEnrollment({ actor, code, codeVerifier, redirectUri, ...target }) {
      if ('reconnectAccountId' in target) {
        const locked = await deps.lockAccount(target.reconnectAccountId, async (lockLost) => {
          const recovery = await legacyGoogleRecovery(actor, target.reconnectAccountId);
          if (!recovery.ok) return recovery;
          const { row, ref, version, requestedScopes, consenters } = recovery;
          const boundAgentPageIds = await deps.accounts.boundAgentPageIds(row.id);
          const { bindings, scope } = planeBindingsFor({ row, boundAgentPageIds, hash: deps.hash });
          if (lockLost?.aborted) return { ok: false, reason: 'store_refused' } as const;
          const exchanged = await deps.plane.oauthExchange({
            ref, providerSlug: 'google', code, codeVerifier, redirectUri,
            requestedScopes: [...requestedScopes], reconnect: { expectedVersion: version },
            bindings: bindings as unknown as Record<string, unknown>,
            scope: scope as unknown as Record<string, unknown>,
            consenters,
          });
          if (!exchanged.ok) return exchanged.reason === 'plane_unavailable'
            ? { ok: false, reason: 'plane_unavailable' } as const
            : { ok: false, reason: 'provider_refused', detail: exchanged.reason } as const;
          if (lockLost?.aborted) return { ok: false, reason: 'store_refused' } as const;
          const updated = await deps.accounts.restoreOAuthCredential({
            id: row.id, expectedPolicyVersion: row.policyVersion, expectedVersion: row.credentialVersion, version: exchanged.version, at: deps.now(),
          });
          return updated === null ? { ok: false, reason: 'store_refused' } as const
            : { ok: true, account: toSafeAccount({ row: updated }), email: exchanged.email } as const;
        });
        return locked.acquired ? locked.result : { ok: false, reason: 'store_refused' };
      }
      const { owner, input } = target;
      const allowed = await creatableOwner(actor, owner);
      if (!allowed.ok) return allowed;
      const verdict = decideGoogleEnrollment({ input, approver: actor.userId as UserId });
      if (!verdict.ok) return verdict;
      const { ownerRef } = allowed;
      const tenantId = deriveTenantId({ owner: ownerRef });
      const row = await deps.accounts.insert({ draft: verdict.draft, owner: ownerRef, tenantId, approvalPolicy: verdict.draft.approvalPolicy });
      const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: deps.hash });
      const consenters: PlanePutBody['consenters'] = ownerRef.kind === 'user' ? { kind: 'owner' } : { kind: 'pinned', userIds: [...(await deps.facts.driveConsenters(ownerRef.driveId))] };
      const exchanged = await deps.plane.oauthExchange({
        ref: { tenantId, accountId: row.id, kind: 'oauth2' },
        providerSlug: 'google',
        code,
        codeVerifier,
        redirectUri,
        requestedScopes: [...verdict.draft.requestedScopes],
        bindings: bindings as unknown as Record<string, unknown>,
        scope: scope as unknown as Record<string, unknown>,
        consenters,
      });
      if (!exchanged.ok) {
        // Refused before anything was stored (the code, the id token, the client): the row goes. A store
        // failure after the exchange may have left material: the row stays not-ready and revocable.
        const nothingStored = exchanged.reason !== 'store_unavailable' && exchanged.reason !== 'write_unverified' && exchanged.reason !== 'lock_unavailable' && exchanged.reason !== 'plane_unavailable';
        if (nothingStored) await deps.accounts.remove(row.id);
        if (exchanged.reason === 'plane_unavailable') return { ok: false, reason: 'plane_unavailable' };
        return nothingStored ? { ok: false, reason: 'provider_refused', detail: exchanged.reason as Extract<PlaneOAuthExchangeResult, { readonly ok: false }>['reason'] } : { ok: false, reason: 'store_refused' };
      }
      // Which Google account it is, in the name the agent and the person see.
      await deps.accounts.setName({ id: row.id, name: `${verdict.draft.name} (${exchanged.email})`.slice(0, 200) });
      // Revoked while the plane exchanged the code: the tokens are erased (`settleFirstPut`).
      const settled = await settleFirstPut({ accounts: deps.accounts, plane: deps.plane, now: deps.now, ref: { tenantId, accountId: row.id, kind: 'oauth2' }, version: exchanged.version });
      return settled.ok ? { ok: true, account: toSafeAccount({ row: settled.row }), email: exchanged.email } : settled;
    },

    async describeAccount({ actor, accountId }) {
      const row = await deps.accounts.find(accountId);
      if (row === null || isSavedSessionRow(row) || !(await accessOf(row, actor)).manage) return refused('account_unavailable');
      return { ok: true, settings: await settingsOf(row) };
    },

    async updateAccount({ actor, accountId, edit, stepUp }) {
      return serialized(accountId, actor, async (row) => {
      const stored = (row.approvalPolicy ?? null) as AccountApprovalPolicy | null;
      const bound = await deps.accounts.boundAgentPageIds(row.id);
      // First as the stored approver: if that cannot widen the policy, the approver stays (no consent needed).
      const asStored = decideAccountEdit({ edit, editor: actor.userId as UserId, storedApprover: stored?.approver ?? null, keepApprover: true, providerSlug: row.providerSlug, sshTarget: sshTargetOfRow(row), providerOrigins: providerOriginsOf(row), loginAccount: row.kind === 'password', now: deps.now() });
      if (!asStored.ok) return asStored;
      const current = planeBindingsFor({ row, boundAgentPageIds: bound, hash: deps.hash }).scope;
      const narrowsAsStored = isScopeNarrowing({ stored: current, next: { ...current, allowedOrigins: [...asStored.allowedOrigins].sort(), approvalPolicy: asStored.approvalPolicy } as PlaneScope });
      const verdict = narrowsAsStored ? asStored : decideAccountEdit({ edit, editor: actor.userId as UserId, storedApprover: null, keepApprover: false, providerSlug: row.providerSlug, sshTarget: sshTargetOfRow(row), providerOrigins: providerOriginsOf(row), loginAccount: row.kind === 'password', now: deps.now() });
      if (!verdict.ok) return verdict;
      const next = { allowedOrigins: verdict.allowedOrigins, approvalPolicy: verdict.approvalPolicy };
      const rebound = await rebindTo({ row, next, boundAgentPageIds: bound, actor, stepUp });
      if (!rebound.ok) return rebound;
      const updated = await recordScope(row, next, rebound.policyVersion);
      if (updated === null) return refused('conflict');
      return { ok: true, settings: await settingsOf(updated) };
      });
    },

    async bindAccount({ actor, accountId, agentPageId, stepUp }) {
      return serialized(accountId, actor, async (row) => {
      if (row.ownerKind !== 'user') return refused('account_unavailable');
      // ADR 0005 §4.3: only to an AGENT page the owner can edit; a binding never shares the account with other people.
      if (!(await deps.facts.isAgentPage(agentPageId)) || (await deps.facts.pagePermission({ actor, pageId: agentPageId })) !== 'edit') return refused('page_unavailable');
      const bound = await deps.accounts.boundAgentPageIds(row.id);
      if (!bound.includes(agentPageId as AgentPageId) && bound.length >= MAX_BOUND_AGENT_PAGES) return refused('bindings_full');
      const nextBound = [...new Set([...bound, agentPageId as AgentPageId])];
      // Plane first, then the row, then the binding: until all three land, the digest the authority
      // signs disagrees with the plane, so the account fails closed — never wider than either side.
      const rebound = await rebindTo({ row, next: unchangedScope(row), boundAgentPageIds: nextBound, actor, stepUp });
      if (!rebound.ok) return rebound;
      const updated = await recordScope(row, unchangedScope(row), rebound.policyVersion);
      if (updated === null) return refused('conflict');
      await deps.accounts.upsertBinding({ accountId: row.id, agentPageId, boundByUserId: actor.userId, at: deps.now() });
      // (A login's saved sign-ins were signed out by `rebindTo`, before the attachment was applied: they were stored
      // with the attachments it had, and a restore would otherwise present ones the plane never stored for them.)
      return { ok: true, settings: await settingsOf(updated) };
      });
    },

    async unbindAccount({ actor, accountId, agentPageId }) {
      return serialized(accountId, actor, async (row) => {
      if (row.ownerKind !== 'user') return refused('account_unavailable');
      // Plane first (a narrowing: no consent). Until the row and binding follow, the account fails closed,
      // and the binding stays listed so a failed detach can simply be retried.
      const nextBound = (await deps.accounts.boundAgentPageIds(row.id)).filter((id) => id !== agentPageId);
      const rebound = await rebindTo({ row, next: unchangedScope(row), boundAgentPageIds: nextBound, actor, stepUp: null });
      if (!rebound.ok) return rebound;
      const updated = await recordScope(row, unchangedScope(row), rebound.policyVersion);
      if (updated === null) return refused('conflict');
      const at = deps.now();
      await deps.accounts.revokeBinding({ accountId: row.id, agentPageId, at });
      // Unattended use on that agent ends with the attachment: re-attaching later never revives it.
      await deps.accounts.revokeDelegationsForPage({ accountId: row.id, agentPageId, at });
      // (Saved sign-ins of a login reach agents through it: `rebindTo` signed them out before the detach was applied.)
      return { ok: true, settings: await settingsOf(updated) };
      });
    },

    async createDelegation({ actor, accountId, agentPageId, expiresAt, stepUp }) {
      const row = await changeable(accountId, actor);
      if (row === null) return refused('account_unavailable');
      if (stepUp === null) return refused('step_up_required');
      const now = deps.now();
      if (!Number.isInteger(expiresAt) || expiresAt < now + MIN_DELEGATION_MS || expiresAt > now + MAX_DELEGATION_MS) return refused('expiry_invalid');
      // The page the unattended runs drive: the owner page, or a page a user-owned account is attached to.
      const pageAdmits = row.ownerKind === 'agent_page' ? row.ownerAgentPageId === agentPageId : (await deps.accounts.boundAgentPageIds(row.id)).includes(agentPageId as AgentPageId);
      if (!pageAdmits) return refused('page_unavailable');
      const policy = (row.approvalPolicy ?? null) as AccountApprovalPolicy | null;
      if (autoApproveOf(policy) === null || policy === null) return refused('auto_approve_required');
      // What is delegated is the policy's reach at this moment: widening the account later widens no delegation.
      await deps.accounts.insertDelegation({
        accountId: row.id,
        agentPageId,
        delegatedByUserId: actor.userId,
        scope: { origins: [...policy.scope.origins], operations: policy.scope.operations.map((operation) => ({ ...operation })), resources: [] },
        expiresAt,
      });
      return { ok: true, settings: await settingsOf(row) };
    },

    async revokeDelegation({ actor, accountId, delegationId }) {
      const row = await deps.accounts.find(accountId);
      if (row === null || !(await accessOf(row, actor)).manage) return refused('account_unavailable');
      const revoked = await deps.accounts.revokeDelegation({ id: delegationId as DelegationId, accountId: row.id, at: deps.now() });
      return revoked ? { ok: true, settings: await settingsOf(row) } : refused('delegation_unavailable');
    },
  };
}

