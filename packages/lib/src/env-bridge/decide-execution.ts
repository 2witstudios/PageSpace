/**
 * The daemon's execution decision (invariant 4): given a grant that has
 * ALREADY passed `verifyGrant`, may this request run on the user's machine —
 * and if so, in what exact, normalized form?
 *
 * The daemon is the policy enforcement point. Server-side gating is necessary
 * but never sufficient: this function consults the machine owner's local policy
 * independently, and a request the server considers allowed but the machine
 * does not is denied. Effective permission is the intersection of the machine's
 * advertised capabilities, the drive's server policy, and the local machine
 * policy. (Those three checks are kept inline rather than routed through
 * `intersectCapabilities` so each failure keeps its own deny reason for the
 * audit log; `intersectCapabilities` is the single-boolean form used for
 * `hello` and UI.)
 *
 * WHAT CONFINEMENT COVERS — stated plainly so M1's negatives test the right
 * thing. Roots confine the paths an agent NAMES: every fs-op path and every
 * cwd must resolve inside a root. Roots do NOT sandbox what a command does
 * once it runs: `exec` with cwd inside a root may still `cat /etc/passwd`.
 * That is by design at this layer — `exec` is gated by the owner's
 * ask/allowlist policy and by the server policy, not by path confinement.
 * (Founder decision recorded on the epic page; if `exec` should ever be
 * root-confined, that is a runner-level sandbox, not a change here.)
 *
 * Deny order is FIXED and tested for every adjacent pair: malformed →
 * no_policy → policy_deny → principal_not_allowed → op_mismatch →
 * op_not_advertised → server_denied → level_denied → machine_denied →
 * cwd_denied → path_denied → approval_expired → approval_mismatch → then `allow` (pre-approved op,
 * fresh approval, or a durable approval covering every subject — GA wave 2,
 * `decide-approval.ts`) or `ask`. `malformed` runs
 * FIRST so "allow" always means "executable": an exec without a command or an
 * fs op without paths never reaches the runner as an allow. All policy gates
 * run BEFORE any path is confined, so a request denied by policy never reaches
 * the probe. Deny always beats ask: an owner is only ever asked about a
 * request that would otherwise run.
 *
 * THE ACCESS LEVEL (LEN-7, LEN-8). The computer carries one level — Files
 * only, Ask me or Full access — stored by PageSpace and delivered to the
 * machine as a signed update; omitted here it is Ask me, the default, which
 * is never wider than the machine behaved before levels existed. The level is
 * a CEILING on what may run at all (`level_denied` for a command or terminal
 * at Files only) and it also decides what the owner's policy may pre-approve:
 * the policy's `ops` pre-approve file operations at every level, but commands
 * and terminals only at Full access. That is the whole of "a policy file can
 * lower the level and never raise it": a policy that lists commands asks for
 * them at Ask me (in `allowlist` mode too — a question, not a refusal), a
 * policy that omits them asks for them at Full access, and only the two
 * together run a command with no click.
 *
 * THE PER-AGENT MARK (LEN-14). `grant.approvalRequired` is the server-signed
 * mark that the request comes from an agent the owner gave an Ask me
 * exception: the request is then decided at Ask me on a Full access computer.
 * It can only lower.
 *
 * THE ALWAYS-ASK SEATBELT (LEN-9). Two things ask at EVERY level, Full access
 * included: a command the daemon recognizes as deleting the owner's home
 * folder or the top of the disk (`always-ask.ts`), and a write directly inside
 * a credential folder of the home directory (`classify-write.ts`). The seatbelt
 * is a recognizer, not a boundary. A seatbelt ask — a list command, or a write
 * into a credential folder — carries NO subject, so it is asked every time and
 * no remembered approval ever covers it; the owner can still answer it once.
 *
 * THE ASK → ALLOW SEAM. In `ask` mode, an op that is not pre-approved is
 * confined and scrubbed FIRST, and the `ask` verdict carries that exact
 * `NormalizedRequest` — the owner sees precisely the cwd, paths, env, and caps
 * they are approving. Approval comes back as `localApproval` on a second call,
 * which yields `allow` with the same normalized request. Contract for the
 * daemon adapter (t08), because this function has no clock and the grant is
 * single-use:
 *   - `verifyGrant` burns the nonce on its first ok. The adapter MUST hold the
 *     already-verified `Grant` across the prompt and call this function again
 *     with it; it must NEVER re-verify the wire grant after asking.
 *   - The grant's `exp` bounds the WHOLE authorization, prompt included. A
 *     human answer that arrives after `exp` is refused here as
 *     `approval_expired` — the adapter supplies `approvedAt` from its clock
 *     and does not get to decide otherwise. A late approval means the agent
 *     must request again with a fresh grant.
 *   - An approval is bound to one `grantId` AND to the exact `NormalizedRequest`
 *     the owner saw: the adapter passes the `ask` verdict's request back as
 *     `localApproval.request`, this function re-normalizes and requires a
 *     byte-identical result (`approval_mismatch` otherwise). It never mutates
 *     the policy.
 *
 * On `allow`, the `NormalizedRequest` is the ONLY thing the runner may execute:
 * confined cwd and paths (real paths), scrubbed env, and timeout / output caps
 * clamped to the machine's limits. A limit that is missing, non-integer,
 * non-finite, or non-positive is replaced by the owner's cap — `child_process`
 * treats `timeout: 0` / `NaN` as DISABLED, so a bogus value must never reach
 * it. Clamping is recorded, not denied, so a long-running agent command
 * degrades to the owner's cap rather than failing.
 */
import { canonicalizeArgs, type Grant, type GrantOp } from './grant';
import type { AdvertisedCapabilities, MachinePolicy, ServerPolicy } from './policy-types';
import { capabilityForOp } from './intersect-capabilities';
import { confinePath, type PathResolver } from './confine-path';
import { scrubEnv } from './scrub-env';
import { findApprovalCoverage, type ApprovalMatchDeps, type DurableApproval } from './decide-approval';
import { ALWAYS_ASK_WRITE_REASONS, sensitiveWrites, type SensitiveWrite, type SensitiveWriteReason } from './classify-write';
import { alwaysAskCommand, type AlwaysAskCommandReason } from './always-ask';
import { DEFAULT_ACCESS_LEVEL, levelAllowsOp, type AccessLevel } from './access-level';

export interface ExecutionRequest {
  readonly op: GrantOp;
  /** Required (non-blank) for `exec`. */
  readonly cmd?: string;
  readonly args?: readonly string[];
  /** Working directory; defaults to the machine's first root. */
  readonly cwd?: string;
  /** File paths named by fs operations; required (non-empty) for `fs_read` / `fs_write`. Each must confine. */
  readonly paths?: readonly string[];
  /**
   * The POSIX mode each written file asks for, index-aligned with `paths` and
   * present for `fs_write` ONLY (hardening A1). `null` where the request named
   * no mode. A length that does not match `paths`, or an entry that is not a
   * non-negative integer or `null`, is `malformed`.
   */
  readonly writeModes?: readonly (number | null)[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface NormalizedRequest {
  readonly op: GrantOp;
  readonly cmd?: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly paths: readonly string[];
  /** The requested modes, index-aligned with `paths`; present for `fs_write` only. Inside `canonicalizeArgs`, so an approval cannot be replayed at another mode. */
  readonly writeModes?: readonly (number | null)[];
  readonly env: Readonly<Record<string, string>>;
  /** Always a positive integer ≤ the owner's cap. */
  readonly timeoutMs: number;
  /** Always a positive integer ≤ the owner's cap. */
  readonly maxBytes: number;
  /** True when a requested limit was not honoured as given (too large, or bogus). */
  readonly clamped: boolean;
}

export type ExecDenyReason =
  | 'malformed'
  | 'no_policy'
  | 'policy_deny'
  | 'principal_not_allowed'
  | 'op_mismatch'
  | 'op_not_advertised'
  | 'server_denied'
  /** The computer's access level does not allow this operation at all (LEN-7): a command or terminal at Files only. */
  | 'level_denied'
  | 'machine_denied'
  | 'cwd_denied'
  | 'path_denied'
  | 'approval_expired'
  | 'approval_mismatch';

/** How an `allow` came about — for the audit line, never for a decision. */
export type AllowBasis =
  | { readonly kind: 'preapproved_op' }
  | { readonly kind: 'fresh_approval' }
  | { readonly kind: 'durable_approval'; readonly approvalIds: readonly string[] };

export type ExecutionVerdict =
  | { readonly kind: 'allow'; readonly request: NormalizedRequest; readonly basis: AllowBasis }
  | {
      readonly kind: 'ask';
      readonly reason: 'op_not_preapproved';
      readonly request: NormalizedRequest;
      /** What a durable approval of this request would be keyed on (`null`: nothing durable can be written; ask every time). */
      readonly subjects: readonly string[] | null;
    }
  | {
      readonly kind: 'ask';
      /** A write that can become a command (hardening A3), or one the always-ask list names (LEN-9): escalated, never refused. */
      readonly reason: 'sensitive_write';
      readonly request: NormalizedRequest;
      readonly subjects: readonly string[] | null;
      /** Which files, and why — what the card and the terminal prompt say out loud. Never empty. */
      readonly sensitive: readonly SensitiveWrite[];
    }
  | {
      readonly kind: 'ask';
      /** A command the always-ask list recognizes (LEN-9). It asks at every level and is never remembered. */
      readonly reason: 'destructive_command';
      readonly request: NormalizedRequest;
      /** Always `null`: no approval of the program ever covers a seatbelt command. */
      readonly subjects: null;
      /** What the daemon recognized, in its closed vocabulary — what the card and the terminal prompt say. */
      readonly alwaysAsk: AlwaysAskCommandReason;
    }
  | { readonly kind: 'deny'; readonly reason: ExecDenyReason };

/**
 * The owner's answer to an `ask` verdict, bound to the grant it was asked
 * about AND to the exact request the owner saw. `approvedAt` (ms since epoch,
 * from the adapter's clock) is compared to the grant's `exp`; an approval after
 * expiry is refused. `request` is the `NormalizedRequest` carried by the `ask`
 * verdict: on approval the request is normalized AGAIN and must be byte-
 * identical, so filesystem drift between prompt and answer (an in-root symlink
 * retargeted from `a` to `b`) can never execute something the owner did not see.
 */
export interface LocalApproval {
  readonly grantId: string;
  readonly approvedAt: number;
  readonly request: NormalizedRequest;
}

export interface DecideExecutionInput {
  readonly grant: Grant;
  readonly request: ExecutionRequest;
  /** `null` when the policy file is missing or unparseable — deny-all. */
  readonly machinePolicy: MachinePolicy | null;
  readonly serverPolicy: ServerPolicy;
  readonly capabilities: AdvertisedCapabilities;
  readonly probe: PathResolver;
  /**
   * The mode a file ALREADY has, for the sensitive-write classifier (Codex P1
   * on hardening A). Injected like `probe`, and called ONLY for `fs_write`,
   * ONLY after confinement, and only for a path whose write names no mode —
   * so it always runs on a resolved real path inside a root, never on one the
   * request named. `null` (or a throw) means "no existing file". Omitted: the
   * classifier sees requested modes only, which is strictly less knowledge and
   * never more permission.
   */
  readonly statMode?: (path: string) => number | null;
  readonly localApproval?: LocalApproval;
  /**
   * The durable approvals in force on this machine (GA wave 2). Consulted
   * AFTER confinement and scrubbing, against the normalised request, and
   * only when the op is not pre-approved and no fresh `localApproval` is
   * being answered. Omitted = none.
   */
  readonly approvals?: ApprovalConsultation;
  /**
   * The computer's access level as PageSpace sent it in the last signed
   * update (LEN-7). Omitted ⇒ Ask me, the default — never wider than this
   * machine behaved before levels existed. The per-agent mark on the grant
   * (`approvalRequired`) lowers it to Ask me for this one request.
   */
  readonly accessLevel?: AccessLevel;
  /**
   * The owner's home directory as CONFIGURED — the spelling the owner's shell
   * uses (bridge form on Windows), which a command names lexically. The core
   * resolves it through `probe` once: a confined file is compared with the
   * REAL home, a command with both spellings (`/home/me` and the
   * `/var/home/me` a link leads to). The always-ask seatbelt (LEN-9) is
   * decided against it; omitted or `null`, the home-folder half of the list
   * is not decided at all.
   */
  readonly homedir?: string | null;
}

export interface ApprovalConsultation extends Omit<ApprovalMatchDeps, 'roots'> {
  readonly entries: readonly DurableApproval[];
  /** ms since epoch, from the adapter's clock. */
  readonly now: number;
}

/**
 * The home folder's real path, through the same resolver confinement uses; a home that cannot be
 * resolved (missing, unreadable, a throw) is kept as configured. Called only once a request has
 * passed the policy gates.
 */
function realHome(homedir: string | null, resolver: PathResolver): string | null {
  if (homedir === null || homedir.length === 0) return homedir;
  try {
    const real = typeof resolver === 'function' ? resolver(homedir) : resolver.realpath(homedir);
    return real ?? homedir;
  } catch {
    return homedir;
  }
}

/** One answer per path per decision; `undefined` in stays `undefined` out, so no probe means no stat. */
function memoizeStatMode(statMode: ((path: string) => number | null) | undefined): ((path: string) => number | null) | undefined {
  if (statMode === undefined) return undefined;
  const seen = new Map<string, number | null>();
  return (path) => {
    const cached = seen.get(path);
    if (cached !== undefined || seen.has(path)) return cached ?? null;
    const mode = statMode(path);
    seen.set(path, mode);
    return mode;
  };
}

function deny(reason: ExecDenyReason): ExecutionVerdict {
  return { kind: 'deny', reason };
}

/** Byte equality without short-circuiting on the first difference. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Shape check: does this request carry what its op needs to be executable at
 * all — and is every field the TYPE the code below assumes? The request comes
 * off the wire, so a hostile frame (`paths: [null]`, `cwd: 42`, `env: 'x'`)
 * must be a `malformed` deny here, never a thrown TypeError further down.
 */
function isWellFormed(request: ExecutionRequest): boolean {
  // Off the wire: inspect as an untyped record so hostile field types are caught, not assumed.
  const r = request as unknown as Record<string, unknown>;
  if (r.cwd !== undefined && !isNonEmptyString(r.cwd)) return false;
  if (r.cmd !== undefined && typeof r.cmd !== 'string') return false;
  if (r.args !== undefined && !(Array.isArray(r.args) && r.args.every((a) => typeof a === 'string'))) return false;
  if (r.paths !== undefined && !(Array.isArray(r.paths) && r.paths.every(isNonEmptyString))) return false;
  if (r.writeModes !== undefined) {
    // Off the wire, so shape first: only `fs_write` has modes at all, every
    // entry is an integer mode or `null`, and the array is index-aligned with
    // `paths` — a shorter one would silently make the LAST files modeless.
    if (request.op !== 'fs_write') return false;
    if (!Array.isArray(r.writeModes)) return false;
    if (!r.writeModes.every((mode) => mode === null || (typeof mode === 'number' && Number.isInteger(mode) && mode >= 0))) return false;
    if (!Array.isArray(r.paths) || r.writeModes.length !== r.paths.length) return false;
  }
  if (r.env !== undefined && (r.env === null || typeof r.env !== 'object' || Array.isArray(r.env))) return false;
  if (r.timeoutMs !== undefined && typeof r.timeoutMs !== 'number') return false;
  if (r.maxBytes !== undefined && typeof r.maxBytes !== 'number') return false;

  switch (request.op) {
    case 'exec':
      return typeof request.cmd === 'string' && request.cmd.trim().length > 0;
    case 'fs_read':
    case 'fs_write':
      return Array.isArray(request.paths) && request.paths.length > 0;
    case 'pty_open':
      return true;
    default:
      return false;
  }
}

/**
 * Resolve a requested limit against the owner's cap. Anything that is not a
 * positive integer is treated as "use the cap" and reported as clamped.
 */
function resolveLimit(requested: number | undefined, cap: number): { readonly value: number; readonly clamped: boolean } {
  if (requested === undefined) return { value: cap, clamped: false };
  if (!Number.isInteger(requested) || requested <= 0) return { value: cap, clamped: true };
  return requested > cap ? { value: cap, clamped: true } : { value: requested, clamped: false };
}

/** The level this request is decided at: the computer's, lowered to Ask me by the per-agent mark (LEN-14). It can only lower. */
function levelForRequest(accessLevel: AccessLevel | undefined, grant: Grant): AccessLevel {
  const level = accessLevel ?? DEFAULT_ACCESS_LEVEL;
  return grant.approvalRequired === true && level === 'full_access' ? 'ask_me' : level;
}

/**
 * Decide whether a verified grant's request may run on this machine.
 * @returns `allow` with the only request the runner may execute, `ask` with
 * the same normalized request for the owner to approve, or a closed-union deny.
 */
export function decideExecution(input: DecideExecutionInput): ExecutionVerdict {
  const { grant, request, machinePolicy, serverPolicy, capabilities, probe, localApproval, approvals } = input;

  if (!isWellFormed(request)) return deny('malformed');
  if (machinePolicy === null) return deny('no_policy');
  if (machinePolicy.mode === 'deny') return deny('policy_deny');
  if (!machinePolicy.principals.includes(grant.principal.userId)) return deny('principal_not_allowed');
  if (grant.op !== request.op) return deny('op_mismatch');

  const op = grant.op;
  if (!capabilities[capabilityForOp(op)]) return deny('op_not_advertised');
  if (!serverPolicy.ops.includes(op)) return deny('server_denied');
  // The level is a ceiling on what may run at all (LEN-7).
  const level = levelForRequest(input.accessLevel, grant);
  if (!levelAllowsOp(level, op)) return deny('level_denied');
  const policyPreapproves = machinePolicy.ops.includes(op);
  if (!policyPreapproves && machinePolicy.mode !== 'ask') return deny('machine_denied');
  // What the policy pre-approves holds at every level for file operations,
  // and only at Full access for commands and terminals: a policy file can
  // lower the level and never raise it (LEN-8).
  const preapproved = policyPreapproves && ((op === 'exec' || op === 'pty_open') ? level === 'full_access' : true);

  // Policy gates passed; only now touch path resolution.
  const roots = machinePolicy.roots;
  const primaryRoot = roots[0];
  if (primaryRoot === undefined) return deny('cwd_denied');
  const cwd = confinePath(request.cwd ?? primaryRoot, roots, probe);
  if (!cwd.ok) return deny('cwd_denied');

  const paths: string[] = [];
  for (const requestedPath of request.paths ?? []) {
    const confined = confinePath(requestedPath, roots, probe);
    if (!confined.ok) return deny('path_denied');
    paths.push(confined.path);
  }

  const env = scrubEnv(request.env, machinePolicy.envAllowlist);
  const timeout = resolveLimit(request.timeoutMs, machinePolicy.maxTimeoutMs);
  const bytes = resolveLimit(request.maxBytes, machinePolicy.maxBytes);

  const normalized: NormalizedRequest = {
    op,
    ...(request.cmd !== undefined && { cmd: request.cmd }),
    ...(request.args !== undefined && { args: request.args }),
    cwd: cwd.path,
    paths,
    ...(request.writeModes !== undefined && { writeModes: [...request.writeModes] }),
    env,
    timeoutMs: timeout.value,
    maxBytes: bytes.value,
    clamped: timeout.clamped || bytes.clamped,
  };

  /**
   * THE WRITE ESCALATION (hardening A3). Confinement answers WHERE a write
   * lands, never WHAT it says: a `.git/hooks/pre-commit` written mode 0o755
   * inside a declared root runs as the owner at their next `git commit`,
   * with no click anywhere. So a sensitive write does NOT take the
   * pre-approved short-circuit below — it falls through to the approval path
   * and, absent an approval, becomes an `ask`. It is an ask and not a deny:
   * the owner is asked about a write that would otherwise have run, so a
   * generous classifier costs one click, and `sensitive_write` never enters
   * the deny order. Computed on the CONFINED paths — the file that would
   * actually be written, not the one that was named.
   *
   * At Full access the owner said not to be asked, so only the always-ask
   * list still escalates there (LEN-9); at Files only and Ask me the
   * escalation is unchanged.
   */
  // Memoised so the classifier and the approval SUBJECT (`approvalSubjects`,
  // which asks the same question) see one answer per path per decision: one
  // stat, and no window in which the two could disagree about a file.
  const statMode = memoizeStatMode(input.statMode);
  const configuredHome = input.homedir ?? null;
  // Confined paths are real paths, so the file rules compare against the real home.
  const homedir = realHome(configuredHome, probe);
  const escalated = op === 'fs_write' ? sensitiveWrites(paths, normalized.writeModes, statMode, homedir) : [];
  const sensitive = level === 'full_access' ? escalated.filter((found) => (ALWAYS_ASK_WRITE_REASONS as readonly SensitiveWriteReason[]).includes(found.reason)) : escalated;
  // An always-ask write (a credential folder) carries NO subject, at every level: like a list
  // command it is asked every time, and no scope the owner picks can remember it. Keyed on the
  // file, one click on the card's main button used to silence the ~/.ssh warning for a whole chat.
  const alwaysAskWrite = sensitive.some((found) => (ALWAYS_ASK_WRITE_REASONS as readonly SensitiveWriteReason[]).includes(found.reason));
  const ask = (subjects: readonly string[] | null): ExecutionVerdict =>
    sensitive.length > 0
      ? { kind: 'ask', reason: 'sensitive_write', request: normalized, subjects: alwaysAskWrite ? null : subjects, sensitive }
      : { kind: 'ask', reason: 'op_not_preapproved', request: normalized, subjects };

  /**
   * THE ALWAYS-ASK SEATBELT (LEN-9). A command the daemon recognizes as
   * deleting the home folder or the top of the disk asks at every level,
   * before any pre-approval or remembered approval can let it through. It is
   * asked once per request: a fresh answer to THIS question runs it, and
   * nothing remembered ever does. It reads COMMANDS (and, below, file
   * writes) — only that. A terminal opened WITH a command (`pty_open` with
   * `cmd`) runs that command, so it is read exactly as an `exec` is; a plain
   * terminal names nothing to read. Nothing typed into a terminal afterwards
   * is looked at, which the Full access warning says in plain words.
   */
  const runsCommand = op === 'exec' || (op === 'pty_open' && normalized.cmd !== undefined && normalized.cmd.trim().length > 0);
  const destructive = runsCommand ? alwaysAskCommand({ cmd: normalized.cmd ?? '', args: normalized.args, cwd: normalized.cwd }, { homedir: configuredHome, ...(homedir !== configuredHome && homedir !== null && { homeAliases: [homedir] }) }) : null;
  const answeredHere = localApproval !== undefined && localApproval.grantId === grant.grantId;
  if (destructive !== null && !answeredHere) return { kind: 'ask', reason: 'destructive_command', request: normalized, subjects: null, alwaysAsk: destructive };

  // An answered question takes the approval path BEFORE any pre-approved
  // shortcut: a pre-approved op can still have asked (the seatbelt), and the
  // answer is then held to the grant's expiry and to the byte-compare like
  // any other.
  if (answeredHere) {
    // The grant bounds the whole authorization, prompt included.
    if (!Number.isFinite(localApproval.approvedAt) || localApproval.approvedAt > grant.exp) return deny('approval_expired');
    // The approval is for the request the owner SAW. Anything that drifted
    // since — filesystem resolution, a tampered copy — is not what was approved.
    if (!sameBytes(canonicalizeArgs(localApproval.request), canonicalizeArgs(normalized))) return deny('approval_mismatch');
    return { kind: 'allow', request: normalized, basis: { kind: 'fresh_approval' } };
  }

  // THE SAME FOR THE ALWAYS-ASK WRITES (LEN-9): a write into a credential folder asks before
  // any pre-approved op or remembered approval can let it through, exactly as a list command
  // does. It carries no subject, so nothing remembered can match it — not even an approval
  // stored for that file before this rule, when the ask was still keyed on the file.
  if (alwaysAskWrite) return ask(null);

  if (preapproved && sensitive.length === 0) return { kind: 'allow', request: normalized, basis: { kind: 'preapproved_op' } };

  // Durable approvals (GA wave 2): matched against the NORMALISED request —
  // confined cwd and paths, scrubbed env — so what an old approval covers is
  // what would run now, not what was asked for. Every subject the request
  // names must be covered; `expired` and `ask` both fall through to asking.
  if (approvals !== undefined) {
    const approvalDeps: ApprovalMatchDeps = {
      resolveArgv0: approvals.resolveArgv0,
      roots,
      statMode,
      homedir,
      ...(approvals.hashCommand !== undefined && { hashCommand: approvals.hashCommand }),
    };
    const coverage = findApprovalCoverage(approvals.entries, grant, normalized, approvals.now, approvalDeps);
    if (coverage.match === 'covered') return { kind: 'allow', request: normalized, basis: { kind: 'durable_approval', approvalIds: coverage.approvalIds } };
    return ask(coverage.subjects);
  }
  return ask(null);
}
