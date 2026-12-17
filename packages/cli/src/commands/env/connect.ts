/**
 * `pagespace env connect <enrollmentId>` — the bridge daemon: the machine end
 * of a local Environment (Local Environments epic, M1 · t08). Runs until
 * Ctrl-C, `pagespace env disconnect`, or a server-signed revoke.
 *
 * This file is argv parsing, wiring and rendering. Every decision is made in
 * `@pagespace/lib/env-bridge/*` through `env-bridge/dispatcher.ts`; the
 * socket lifecycle is `env-bridge/ws-client.ts`; the only process-spawning
 * code is `env-bridge/exec-runner.ts`. What is decided HERE, before anything
 * connects:
 *
 *  - the machine credential must exist and be fully enrolled (a pending
 *    record from an interrupted `env enroll` is not enrolled);
 *  - the policy file is loaded once and its status printed — missing or
 *    untrusted ⇒ the daemon still starts, advertises, and denies everything
 *    (`no_policy`), never crashes (invariant 5);
 *  - `ask` mode asks in the terminal when there is one, and otherwise (or
 *    with PAGESPACE_ENV_ASK=chat) freezes each request under a challenge for
 *    the owner's click in the PageSpace chat (GA wave 2, Tier B) — never a
 *    silent deny, never a silent allow. No passkey is involved anywhere
 *    (LEN-1, ADR 0010): the click is the signed-in owner's, and the machine
 *    still runs only the exact request it froze.
 *  - the computer's ACCESS LEVEL (LEN-7) arrives as a server-signed update on
 *    connect; until then the daemon runs at Ask me. Each applied level is
 *    said out loud here, with the level this machine EFFECTIVELY applies once
 *    its policy file is taken into account.
 *
 * AUTH-EXEMPT (`run.ts`): a machine has no login; its key is its credential.
 * Long-running (`routes.ts`): the handler resolves once the first connect is
 * under way and the process lives on the socket; exits go through `exit`.
 */
import { randomUUID } from 'node:crypto';
import * as clack from '@clack/prompts';
import { appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir as osHomedir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import WebSocket from 'ws';
import { decodeBase64, heldApprovals } from '../../env-bridge/lib-core.js';
import type { Frame, MachinePolicy, PathProbe, ServerPolicy } from '../../env-bridge/lib-core.js';
import { createCredentialStore } from '../../credentials/store.js';
import type { CredentialStore } from '../../credentials/store.js';
import { machineProfileName } from '../../credentials/serialize.js';
import { EXIT_RUNTIME_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR } from '../../exit-codes.js';
import type { CommandHandler } from '../../router/router.js';
import { signWithMachineKey, type SignWithMachineKey } from '../../env-bridge/keypair.js';
import { createEphemeralX25519, ed25519Verify, envBridgeHash, envBridgeHkdf, envBridgeHmac } from '../../env-bridge/crypto.js';
import { createAuditLog, defaultAuditPath } from '../../env-bridge/audit-log.js';
import { createAskPrompter, describeScope, describeSubject } from '../../env-bridge/ask.js';
import { createApprovalsStore, defaultApprovalsPath, writeApprovalsFile } from '../../env-bridge/approvals-store.js';
import { createChallengeStore } from '../../env-bridge/challenge-store.js';
import { NO_POSIX_SHELL_MESSAGE, resolveCommand, windowsApprovalArgv0, type CommandResolverDeps } from '../../env-bridge/command-resolver.js';
import { ACCESS_LEVEL_LABELS, DEFAULT_APPROVAL_SCOPE, TERMINAL_APPROVAL_SCOPES, type ApprovalScope } from '../../env-bridge/lib-core.js';
import { createDispatcher, daemonCapabilities, type AccessLevelApplied } from '../../env-bridge/dispatcher.js';
import { loadNodePtyRunner, type PtyRunner } from '../../env-bridge/pty-runner.js';
import { createPtySessions } from '../../env-bridge/pty-sessions.js';
import { createNodeExecRunner, type ExecRunner } from '../../env-bridge/exec-runner.js';
import { createFsRunner, type FsRunner } from '../../env-bridge/fs-runner.js';
import { createDaemonNonceStore } from '../../env-bridge/nonce-store.js';
import { createPathProbe, createStatMode } from '../../env-bridge/path-probe.js';
import { platformPaths } from '../../env-bridge/platform-paths.js';
import { decodeMachinePolicy, defaultPolicyPath, describePolicyRefusal, loadMachinePolicy, openPolicyFile, type FileIdentity, type OpenedPolicyFile, describePolicyWarnings } from '../../env-bridge/policy.js';
import { signHello } from '../../env-bridge/result-signer.js';
import { BridgeTokenError, mintBridgeToken } from '../../env-bridge/token.js';
import { assertSecureHost, bridgeSocketUrl } from '../../env-bridge/secure-host.js';
import { createBridgeConnection, DEFAULT_BACKOFF, DEFAULT_FRAME_LIMITS, DEFAULT_IDLE_TIMEOUT_MS, type BridgeConnection, type SocketFactory } from '../../env-bridge/ws-client.js';
import { isEnrolledMachineCredential, resolveHostFor } from '../env.js';

type Fetch = typeof globalThis.fetch;

/** The daemon's process identity, stored beside the pid so `env disconnect` can refuse a reused pid (never signal a stranger). */
export interface PidRecord {
  readonly pid: number;
  /** ms since epoch; the record is re-written on a heartbeat so a stale file is detectable by age. */
  readonly startedAt: number;
  /** argv0 identity — a bare pid file left by some other tool is not ours. */
  readonly argv0: string;
}

export interface PidFileStore {
  write(path: string, record: PidRecord): Promise<void>;
  remove(path: string): Promise<void>;
}

/**
 * `env disconnect`'s request to stop, on Windows. There, `process.kill` is
 * TerminateProcess: the daemon would die without running its shutdown — its
 * children left running, its pid file left behind. So `env disconnect`
 * writes this file instead, naming the `startedAt` of the record it
 * validated, and the daemon polls for it and shuts down the ordinary way. A
 * request naming another `startedAt` (left for an earlier daemon) is
 * removed and ignored.
 */
export interface StopRequest {
  readonly startedAt: number;
}

export interface StopFileStore {
  /** `null` when there is none (or it is not a stop request). */
  read(path: string): Promise<StopRequest | null>;
  remove(path: string): Promise<void>;
}

/** How often a Windows daemon looks for a stop request. */
export const STOP_POLL_MS = 1_000;

/** How often the pid record is refreshed while the daemon lives; `env disconnect` treats a record older than PID_STALE_MS as dead. */
export const PID_HEARTBEAT_MS = 30_000;

/** Everything `env connect` needs from the outside world, injected so the daemon is unit-testable end to end. */
export interface EnvConnectHandlerDeps {
  readonly createCredentialStore: () => CredentialStore;
  readonly fetch: Fetch;
  readonly sign: SignWithMachineKey;
  readonly now: () => number;
  readonly homedir: string;
  readonly uid: number;
  readonly pid: number;
  readonly argv0: string;
  readonly platform: NodeJS.Platform | string;
  readonly openPolicy: (path: string) => OpenedPolicyFile | null;
  /** Windows: resolve junctions and links in the policy/approvals path before trusting its location; defaults to `realpathSync.native`. */
  readonly realpathNative?: (path: string) => string;
  /** Windows: the identity of the file at a resolved path, compared with the one the policy/approvals descriptor read; defaults to `statSync(…, { bigint: true })`. */
  readonly fileIdentityOf?: (path: string) => FileIdentity;
  readonly appendAuditLine: (path: string, line: string) => Promise<void>;
  readonly pidFile: PidFileStore;
  /** Windows only: where `env disconnect` asks this daemon to stop (see `StopRequest`). */
  readonly stopFile: StopFileStore;
  readonly probe: PathProbe;
  /** The mode an existing file already has — the sensitive-write classifier's "will this still be executable?" (Codex P1 on hardening A). */
  readonly statMode: (path: string) => number | null;
  readonly createExecRunner: (resolver: CommandResolverDeps) => ExecRunner;
  readonly createFsRunner: () => FsRunner;
  /** The terminal runner (M2); `null` when the native PTY library cannot load here — the daemon then advertises `pty: false`. */
  readonly createPtyRunner: (resolver: CommandResolverDeps) => Promise<PtyRunner | null>;
  readonly createSocket: SocketFactory;
  readonly confirm: (message: string) => Promise<boolean>;
  /** How long a terminal approval is remembered (GA wave 2); omitted ⇒ the default scope. */
  readonly chooseScope?: (subjects: readonly string[]) => Promise<ApprovalScope>;
  /** The atomic 0600 writer for `~/.pagespace/env-approvals.json`. */
  readonly writeApprovals: (path: string, content: string) => Promise<void>;
  /** Id for an approval the terminal prompt writes. */
  readonly approvalId: () => string;
  /** Id for a pending chat approval (a challenge). */
  readonly challengeId: () => string;
  /** This process's hello epoch; defaults to a random UUID minted once per process. Injectable for tests. */
  readonly daemonEpoch?: string;
  /** Register a handler for SIGINT / SIGTERM. */
  readonly onSignal: (handler: (signal: string) => void) => void;
  readonly exit: (code: number) => void;
  /** Test hook: observe the live connection and runner. */
  readonly desktop?: {
    policyContent: string;
    isApprovedRootAvailable: () => boolean;
    onStatus: (status: 'connected' | 'reconnecting' | 'revoked' | 'superseded') => void;
    /**
     * Receives a synchronous `endAll` that kills every command and terminal this
     * worker started. Desktop restarts a worker that dies, and those run in their
     * own process groups, so the worker calls it on exit: none outlives it to keep
     * changing the folder under the replacement.
     */
    onRunning?: (endAll: () => void) => void;
  };
  readonly onStarted?: (controls: { connection: BridgeConnection; execRunner: ExecRunner }) => void;
}

/** `PAGESPACE_ENV_ASK=chat` sends every ask to the PageSpace chat even when a terminal is attached; without a terminal the chat is the only place to ask. */
export const ASK_MODE_ENV_VAR = 'PAGESPACE_ENV_ASK';

type ConnectContext = Pick<Parameters<CommandHandler>[0], 'env' | 'stderr' | 'isTTY'>;
type ConnectIntent = Pick<Parameters<CommandHandler>[1], 'args'> & { flags: { host?: string } };

function askInChat(ctx: ConnectContext): boolean {
  return !ctx.isTTY || ctx.env[ASK_MODE_ENV_VAR]?.trim().toLowerCase() === 'chat';
}

/**
 * What the daemon says when PageSpace sets this computer's access level
 * (LEN-8). Two facts, both out loud: the level the owner chose in PageSpace,
 * and the level THIS machine applies once its own policy file is taken into
 * account — because a policy file can lower the level and never raise it,
 * and an owner who chose Full access and is still being asked deserves to
 * know why, in one line, where the question appears.
 */
export function describeAppliedAccessLevel(applied: AccessLevelApplied): string {
  const head = applied.cappedOnConnect === true ? `Access level: ${ACCESS_LEVEL_LABELS[applied.level]} until PageSpace confirms this computer's level.` : `Access level: ${ACCESS_LEVEL_LABELS[applied.level]} (set in PageSpace).`;
  if (applied.effective === 'none') return `${head} This machine applies nothing: its policy file denies everything.`;
  const effective = ACCESS_LEVEL_LABELS[applied.effective];
  if (applied.effective === applied.level) {
    // Commands run silently, but a terminal is still a question: said here, so the owner is not surprised by it.
    const terminal = applied.effective === 'full_access' && applied.terminalsAsk ? ' Commands run without asking; a terminal still asks, because this policy file does not list pty_open.' : '';
    return `${head} This machine applies ${effective}.${terminal}`;
  }
  const why = applied.effective === 'files_only'
    ? 'its policy file refuses commands and terminals'
    : 'its policy file does not pre-approve commands, so each one waits for your approval';
  return `${head} This machine applies ${effective}: ${why}. A policy file can lower the level and never raise it.`;
}

/** The policy warnings about `ops` a Desktop worker's synthesized policy always carries; its owner has no file to act on them. */
const DESKTOP_SYNTHESIZED_WARNINGS: ReadonlySet<string> = new Set(['exec_allowlisted', 'pty_preapproved']);

export function pidFilePath(homedir: string, enrollmentId: string): string {
  return `${homedir}/.pagespace/env-connect.${enrollmentId}.pid`;
}

export function stopFilePath(homedir: string, enrollmentId: string): string {
  return `${homedir}/.pagespace/env-connect.${enrollmentId}.stop`;
}

export function createEnvConnectHandler(deps: EnvConnectHandlerDeps) {
  return async (ctx: ConnectContext, intent: ConnectIntent) => {
    const [enrollmentId] = intent.args;
    if (!enrollmentId) {
      ctx.stderr.write('Usage: pagespace env connect <enrollmentId> [--host <url>]\n');
      return EXIT_USAGE_ERROR;
    }
    let host: string;
    try {
      host = assertSecureHost(resolveHostFor(ctx, intent.flags));
    } catch (error) {
      ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_RUNTIME_ERROR;
    }
    const store = deps.createCredentialStore();
    const profile = machineProfileName(enrollmentId);
    const credential = await store.get(host, profile);
    if (!isEnrolledMachineCredential(credential)) {
      ctx.stderr.write(`No machine credential for enrollment ${enrollmentId} on ${host}. Run "pagespace env enroll <enrollmentId> <code>" first.\n`);
      return EXIT_RUNTIME_ERROR;
    }
    const serverPublicKey = decodeBase64(credential.serverPublicKey);
    if (serverPublicKey === null) {
      ctx.stderr.write(`The pinned server key for enrollment ${enrollmentId} is unreadable; re-enroll this machine.\n`);
      return EXIT_RUNTIME_ERROR;
    }

    // Policy: loaded once; its absence is a running daemon that denies everything.
    const policyPath = defaultPolicyPath(ctx.env, deps.homedir);
    const trust = {
      uid: deps.uid,
      platform: deps.platform,
      homedir: deps.homedir,
      ...(deps.realpathNative !== undefined && { realpath: deps.realpathNative }),
      ...(deps.fileIdentityOf !== undefined && { identityOf: deps.fileIdentityOf }),
    };
    // A Desktop worker's ops are SYNTHESIZED (desktop-worker.ts): the level alone decides, and its
    // owner has no file to edit — the two ops warnings would point at ops the owner cannot remove,
    // so they are skipped. Its roots are the folder the owner picked, so `root_is_home` still says
    // (and audits) that the pick was the whole home folder. A CLI daemon's policy is the owner's own
    // file, where every warning is advice they can act on.
    const policyWarningsFor = (policy: MachinePolicy) =>
      describePolicyWarnings(policy, { homedir: deps.homedir }, deps.platform).filter((warning) => !deps.desktop || !DESKTOP_SYNTHESIZED_WARNINGS.has(warning.code));
    const loaded = deps.desktop
      ? decodeMachinePolicy(policyPath, deps.desktop.policyContent, deps.platform)
      : loadMachinePolicy({ path: policyPath, ...trust, open: deps.openPolicy });
    if (deps.desktop && !loaded.policy) return EXIT_RUNTIME_ERROR;
    if (loaded.policy === null) {
      ctx.stderr.write(`${describePolicyRefusal(loaded.reason ?? 'missing', policyPath)}\n`);
    } else {
      ctx.stderr.write(`Policy ${policyPath}: mode ${loaded.policy.mode}, principals ${loaded.policy.principals.join(', ') || '(none)'}, ops ${loaded.policy.ops.join(', ') || '(none)'}, roots ${loaded.policy.roots.join(', ')}\n`);
      for (const warning of policyWarningsFor(loaded.policy)) ctx.stderr.write(`${warning.message}\n`);
      if (loaded.policy.mode === 'ask') {
        ctx.stderr.write(
          askInChat(ctx)
            ? `Policy mode "ask": requests that are not pre-approved will wait for your click in the PageSpace chat${ctx.isTTY ? ` (${ASK_MODE_ENV_VAR}=chat)` : ' (no terminal to ask on)'}.\n`
            : `Policy mode "ask": requests that are not pre-approved will prompt in this terminal (set ${ASK_MODE_ENV_VAR}=chat to answer in the PageSpace chat instead).\n`,
        );
      }
    }

    const log = (line: string) => ctx.stderr.write(`[env connect] ${line}\n`);
    const auditPath = defaultAuditPath(ctx.env, deps.homedir);
    const audit = createAuditLog({ appendLine: (line) => deps.appendAuditLine(auditPath, line), now: deps.now, onError: log });
    // GA wave 3, leaf 7 (generalised in hardening A6): every widening the
    // owner's policy carries is honoured — it is their own file — and audited
    // ONCE at connect, so the trail says what this daemon started with. The
    // loop is over CODES: a new warning is audited by existing, not by adding
    // another special case here. A Desktop worker's policy is not the owner's
    // file (see above), so it is audited with none.
    if (loaded.policy !== null) {
      for (const warning of policyWarningsFor(loaded.policy)) {
        await audit.record({ grantId: null, principal: null, op: 'policy', verdict: `policy_warning:${warning.code}`, argsHash: null, exitCode: null });
      }
    }
    const resolver: CommandResolverDeps = {
      platform: deps.platform,
      env: ctx.env,
      isExecutableFile: (path) => isExecutable(path, deps.platform),
      isDirectory: (path) => isDirectory(path),
      listDir: (path) => listDir(path),
    };
    // Windows: agents run every shell command as `sh -c …`; say NOW if there is no sh, not at the first failed command.
    if (deps.platform === 'win32' && resolveCommand('sh', resolver) === null) ctx.stderr.write(`Warning: ${NO_POSIX_SHELL_MESSAGE}\n`);
    const execRunner = deps.createExecRunner(resolver);
    const fsRunner = deps.createFsRunner();
    const ptyRunner = await deps.createPtyRunner(resolver);
    // Terminal output is pushed on whatever socket is live; bound once the connection exists below.
    let pushFrame: (frame: Frame) => void = () => undefined;
    let socketBacklog: () => number = () => 0;
    const pty = ptyRunner === null
      ? undefined
      : createPtySessions({ runner: ptyRunner, hkdf: envBridgeHkdf, hmac: envBridgeHmac, newEphemeral: createEphemeralX25519, newSessionId: () => `pty_${randomUUID()}`, push: (frame) => pushFrame(frame), backlog: () => socketBacklog(), audit, log });
    if (ptyRunner === null) log('terminals unavailable: the native PTY library did not load on this machine (pty: false)');
    const ask = loaded.policy?.mode === 'ask' && ctx.isTTY ? createAskPrompter({ confirm: deps.confirm, chooseScope: deps.chooseScope, write: (chunk) => ctx.stderr.write(chunk) }) : null;
    // Tier B: a request the terminal cannot (or should not) be asked about is
    // frozen here and answered by the owner's click in the chat.
    const challenges = createChallengeStore({ newId: deps.challengeId });
    // The owner's home folder as the core compares paths: POSIX as-is, Windows in bridge form —
    // and as CONFIGURED, the spelling a command names it by. The core resolves it through the
    // same probe for the confined file rules, and checks commands against both spellings: a home
    // reached through a link (`/home` -> `/var/home`) is recognized either way.
    const bridgeHomedir = deps.platform === 'win32' ? platformPaths(deps.platform).toBridge(deps.homedir) : deps.homedir;

    // Durable approvals (GA wave 2): the machine's own file, through the same
    // one-descriptor adapter and trust rules as the policy. Re-read at every
    // decision; written only after an owner's byte-compared approval.
    const approvalsPath = defaultApprovalsPath(ctx.env, deps.homedir);
    const approvals = createApprovalsStore({ path: approvalsPath, ...trust, open: deps.openPolicy, write: deps.writeApprovals, now: deps.now, log });
    const approvalsLoaded = approvals.reload();
    ctx.stderr.write(
      approvalsLoaded.reason === null || approvalsLoaded.reason === 'missing'
        ? `Approvals ${approvalsPath}: ${approvalsLoaded.approvals.length} in force.\n`
        : `Approvals ${approvalsPath}: ignored (${approvalsLoaded.reason}) — every non-pre-approved request will ask.\n`,
    );
    ctx.stderr.write("Access level: Ask me until PageSpace sends this computer's level, which it does on connect and whenever you change it in the environment's settings.\n");

    const dispatcher = createDispatcher({
      envId: credential.envId,
      enrollmentId: credential.enrollmentId,
      serverKeyId: credential.serverKeyId,
      serverPublicKey,
      privateKey: credential.privateKey,
      sign: deps.sign,
      verify: ed25519Verify,
      hash: envBridgeHash,
      now: deps.now,
      startedAt: deps.now(),
      nonces: createDaemonNonceStore(),
      policy: () => deps.desktop?.isApprovedRootAvailable() === false ? null : loaded.policy,
      probe: deps.probe,
      ...(deps.platform === 'win32' && { toBridgePath: platformPaths(deps.platform).toBridge }),
      statMode: deps.statMode,
      execRunner,
      fsRunner,
      ...(pty !== undefined && { pty }),
      audit,
      ask,
      approvals,
      // Windows: a shell or script host never gets a durable-approval subject
      // (`isWindowsScriptHost`) — approving cmd.exe once must not approve every script.
      // The real long name is classified, so an 8.3 alias (POWERS~1.EXE) cannot pass for an ordinary program.
      resolveArgv0: (name) => {
        const resolved = resolveCommand(name, resolver);
        return deps.platform === 'win32' ? windowsApprovalArgv0(resolved, deps.realpathNative ?? realpathSync.native) : resolved;
      },
      ids: { approvalId: deps.approvalId },
      challenges,
      preferChat: askInChat(ctx),
      // The owner's home folder, in the form the core compares paths in, for
      // the always-ask seatbelt (LEN-9).
      ...(bridgeHomedir !== null && { homedir: bridgeHomedir }),
      // Said out loud when PageSpace sets this computer's level (LEN-8).
      onAccessLevel: deps.desktop
        ? (applied) => log(describeAppliedAccessLevel(applied).toLowerCase())
        : (applied) => ctx.stderr.write(`${describeAppliedAccessLevel(applied)}\n`),
      log,
      limits: DEFAULT_FRAME_LIMITS,
    });

    const daemonEpoch = deps.daemonEpoch ?? randomUUID();
    const pidPath = pidFilePath(deps.homedir, enrollmentId);
    let exiting = false;
    // A pid write that a heartbeat tick already started; shutdown awaits it
    // before removing the file, so an in-flight write can never recreate a
    // stale pid file after disconnect.
    let inFlightPidWrite: Promise<void> = Promise.resolve();
    let stopHeartbeat = () => undefined as void;
    let stopStopPoll = () => undefined as void;
    const shutdown = async (code: number, why: string) => {
      if (exiting) return;
      exiting = true;
      stopHeartbeat();
      stopStopPoll();
      connection.stop(why);
      execRunner.killAll();
      pty?.killAll();
      await inFlightPidWrite.catch(() => undefined);
      await deps.pidFile.remove(pidPath).catch(() => undefined);
      deps.exit(code);
    };

    const connection = createBridgeConnection({
      url: bridgeSocketUrl(host, credential.envId),
      // The lifetime rides along so the connection renews in-band before expiry (terminals outlive the short TTL).
      mintToken: async () => {
        try {
          const minted = await mintBridgeToken({ host, credential, fetch: deps.fetch, sign: deps.sign });
          return typeof minted.expiresInMs === 'number' && minted.expiresInMs > 0 ? { token: minted.token, expiresInMs: minted.expiresInMs } : minted.token;
        } catch (error) {
          // A Desktop computer offline when it was revoked misses the signed revoke (410 here); one offline when it was
          // deleted finds no enrollment at all (404 naming `not_found`). A bare 404 is a server with local environments
          // switched off: retried, never treated as revoked, which would delete the key.
          const gone = error instanceof BridgeTokenError && (error.status === 410 || (error.status === 404 && error.reason === 'not_found'));
          if (deps.desktop && gone) {
            deps.desktop.onStatus('revoked');
            void shutdown(EXIT_RUNTIME_ERROR, 'revoked');
          }
          throw error;
        }
      },
      // `daemonEpoch` (GA wave 3, Codex P2 #7): minted ONCE per process — a reconnect keeps it, a restart changes it — and
      // attested inside the signed hello, so the server may expire this process's session approvals when it changes.
      hello: () => signHello({
        type: 'hello', envId: credential.envId, policyDigest: loaded.digest, daemonEpoch,
        // LEN-36: what this machine will honour right now, read from its own store at every connect, so PageSpace's approvals
        // list shows (and can revoke) every one — including any it never recorded. Read-only: the hello never writes the store.
        approvals: heldApprovals(approvals.entries(), credential.envId, deps.now()),
        // What this machine CAN do. What it MAY do is the access level's to say (LEN-7), decided per request.
        capabilities: daemonCapabilities(pty !== undefined),
      }, { privateKey: credential.privateKey, sign: deps.sign }),
      dispatcher,
      audit,
      createSocket: deps.createSocket,
      deleteKey: () => store.delete(host, profile),
      onSuperseded: () => {
        // Terminal for Desktop too: it must not restart a worker another daemon took over, or the two would trade the env forever.
        deps.desktop?.onStatus('superseded');
        ctx.stderr.write(`Another daemon took over this environment (${credential.envId}); this one stops. Run "pagespace env disconnect ${enrollmentId}" on the other machine first if that was not intended.\n`);
        void shutdown(EXIT_RUNTIME_ERROR, 'superseded');
      },
      onRevoked: () => {
        deps.desktop?.onStatus('revoked');
        ctx.stderr.write(`This machine's enrollment ${enrollmentId} was REVOKED by the server. The machine key has been deleted from the credential store; re-enroll to connect again.\n`);
        void shutdown(EXIT_RUNTIME_ERROR, 'revoked');
      },
      log,
      limits: DEFAULT_FRAME_LIMITS,
      backoff: DEFAULT_BACKOFF,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      // A terminal's channel lived with the socket it was opened on.
      onAuthorized: () => deps.desktop?.onStatus('connected'),
      onSocketClosed: () => {
        pty?.killAll();
        if (deps.desktop && !exiting) {
          execRunner.killAll();
          deps.desktop.onStatus('reconnecting');
        }
      },
    });
    pushFrame = (frame) => connection.push(frame);
    socketBacklog = () => connection.backlog();

    deps.onSignal((signal) => {
      ctx.stderr.write(`\n${signal}: disconnecting.\n`);
      void shutdown(EXIT_SUCCESS, signal);
    });

    if (deps.desktop) {
      deps.desktop.onRunning?.(() => {
        execRunner.killAll();
        pty?.killAll();
      });
      connection.start();
      return EXIT_SUCCESS;
    }

    const pidRecord: PidRecord = { pid: deps.pid, startedAt: deps.now(), argv0: deps.argv0 };
    const writePid = (): Promise<void> => {
      if (exiting) return Promise.resolve();
      inFlightPidWrite = deps.pidFile.write(pidPath, pidRecord).catch((error) => {
        log(`could not write ${pidPath} (env disconnect will not find this daemon): ${error instanceof Error ? error.message : String(error)}`);
      });
      return inFlightPidWrite;
    };
    // Windows: a stop request left for an EARLIER daemon is cleared BEFORE
    // this daemon's pid record is published — after it, an `env disconnect`
    // that read the new record could have its fresh request deleted here
    // (CodeRabbit on #3057). Requests arriving later are matched by startedAt.
    const stopPath = stopFilePath(deps.homedir, enrollmentId);
    if (deps.platform === 'win32') await deps.stopFile.remove(stopPath).catch(() => undefined);
    await writePid();
    // Refresh the record so its age proves the daemon is still alive (a crashed
    // daemon's file goes stale and env disconnect refuses to signal its pid).
    const pidTimer = setInterval(() => void writePid(), PID_HEARTBEAT_MS);
    if (typeof pidTimer.unref === 'function') pidTimer.unref();
    stopHeartbeat = () => clearInterval(pidTimer);

    // Windows: `env disconnect` cannot signal (see `StopRequest`); it leaves a
    // stop request naming this daemon's startedAt, polled here. One left for
    // an earlier daemon was cleared above, before the pid record went out.
    if (deps.platform === 'win32') {
      let polling = false;
      const stopTimer = setInterval(() => {
        if (polling || exiting) return;
        polling = true;
        void deps.stopFile
          .read(stopPath)
          .then(async (request) => {
            if (request === null) return;
            await deps.stopFile.remove(stopPath).catch(() => undefined);
            if (request.startedAt !== pidRecord.startedAt) return;
            ctx.stderr.write('\nenv disconnect: disconnecting.\n');
            await shutdown(EXIT_SUCCESS, 'disconnect');
          })
          .catch(() => undefined)
          .finally(() => {
            polling = false;
          });
      }, STOP_POLL_MS);
      if (typeof stopTimer.unref === 'function') stopTimer.unref();
      stopStopPoll = () => clearInterval(stopTimer);
    }

    ctx.stderr.write(`Connecting environment ${credential.envId} (enrollment ${enrollmentId}) to ${host}. Audit log: ${auditPath}. Ctrl-C to disconnect.\n`);
    connection.start();
    deps.onStarted?.({ connection, execRunner });
    return EXIT_SUCCESS;
  };
}

// ---- production bindings ----------------------------------------------------

/** POSIX: a file with an execute bit. Windows has no execute bits (`stat` never sets them); there the resolver only asks about PATHEXT names, so a file is enough. */
function isExecutable(path: string, platform: NodeJS.Platform | string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (platform === 'win32' || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listDir(path: string): readonly string[] {
  return readdirSync(path);
}

export const nodeStopFile: StopFileStore = {
  async read(path) {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return null;
      const { startedAt } = parsed as Partial<StopRequest>;
      return typeof startedAt === 'number' && Number.isFinite(startedAt) ? { startedAt } : null;
    } catch {
      return null;
    }
  },
  async remove(path) {
    await unlink(path);
  },
};

export const nodePidFile: PidFileStore = {
  async write(path, record) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  },
  async remove(path) {
    await unlink(path);
  },
};

async function appendAuditLine(path: string, line: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, line, { mode: 0o600 });
}

async function clackConfirm(message: string): Promise<boolean> {
  const answer = await clack.confirm({ message, initialValue: false });
  return answer === true;
}

/** The scope picker after an approval; Ctrl-C here is a decline (the prompter treats a throw as one). */
async function clackChooseScope(subjects: readonly string[]): Promise<ApprovalScope> {
  const answer = await clack.select<ApprovalScope>({
    message: `Remember this approval of ${subjects.map(describeSubject).join(', ')} for how long?`,
    initialValue: DEFAULT_APPROVAL_SCOPE,
    options: TERMINAL_APPROVAL_SCOPES.map((scope) => ({ value: scope, label: describeScope(scope) })),
  });
  if (clack.isCancel(answer)) throw new Error('cancelled');
  return answer;
}

const nodeEnvConnectDeps: EnvConnectHandlerDeps = {
  createCredentialStore,
  fetch: (...args) => globalThis.fetch(...args),
  sign: signWithMachineKey,
  now: Date.now,
  homedir: osHomedir(),
  uid: userInfo().uid,
  pid: process.pid,
  argv0: 'pagespace',
  platform: process.platform,
  openPolicy: openPolicyFile,
  appendAuditLine,
  pidFile: nodePidFile,
  stopFile: nodeStopFile,
  probe: createPathProbe(),
  statMode: createStatMode(),
  createExecRunner: createNodeExecRunner,
  createFsRunner: () => createFsRunner(),
  createPtyRunner: loadNodePtyRunner,
  createSocket: (url, headers) => new WebSocket(url, { headers }),
  confirm: clackConfirm,
  chooseScope: clackChooseScope,
  writeApprovals: writeApprovalsFile,
  approvalId: () => `local_${crypto.randomUUID()}`,
  challengeId: () => `ch_${crypto.randomUUID()}`,
  onSignal: (handler) => {
    process.on('SIGINT', () => handler('SIGINT'));
    process.on('SIGTERM', () => handler('SIGTERM'));
    // Windows: Ctrl-Break, and the console window closing (a few seconds' grace before the OS ends the process).
    if (process.platform === 'win32') {
      process.on('SIGBREAK', () => handler('SIGBREAK'));
      process.on('SIGHUP', () => handler('SIGHUP'));
    }
  },
  exit: (code) => process.exit(code),
};

export const envConnectHandler: CommandHandler = createEnvConnectHandler(nodeEnvConnectDeps);

export function createDesktopEnvConnectHandler(overrides: Pick<EnvConnectHandlerDeps, 'createCredentialStore' | 'createFsRunner' | 'onSignal' | 'desktop' | 'exit'>) {
  return createEnvConnectHandler({
    ...nodeEnvConnectDeps,
    ...overrides,
    pidFile: { write: async () => {}, remove: async () => {} },
    // The level decides whether a terminal may open (LEN-7); the runner is loaded wherever the native library is.
    createPtyRunner: loadNodePtyRunner,
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(20_000) }),
  });
}
