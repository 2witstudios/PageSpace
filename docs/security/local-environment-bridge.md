# Local Environment Bridge — Security Posture (Local Environments epic, GA)

**Status:** DRAFT FOR REVIEW — the internal record for the auditor, the DPO, the operator,
and the founder deciding whether to set `LOCAL_ENVS_ENABLED=true` in cloud. Written against
integration branch `pu/local-env-ga` at `ea7357bb0` (waves 1, 2 and 3 merged). Every claim below
names the file that makes it true; a claim the merged code does not yet make is marked
**PENDING** and must not be read as done. The only PENDING work left is the exit gate. The customer-facing page
(`apps/marketing/src/app/docs/security/local-environments/page.tsx`) is derived from this
document and may not say anything this one does not.

Source records: epic page `j945few5ssv75k5ad0bowbb4` (the 13 invariants, decisions [D-1]–[D-6],
the Codex and OWASP reviews); plan `~/.claude/plans/elegant-stirring-crown.md` (review findings
1–6, quoted verbatim where marked).

## Context

A local environment is a computer the user owns — a laptop, a workstation, a server — enrolled
as a first-class PageSpace environment (`drive_envs.substrate = 'local'`,
`packages/db/src/schema/drive-envs.ts`) so that an agent session can read and write files and
run commands on it. A daemon on that computer (`pagespace env connect`,
`packages/cli/src/commands/env/connect.ts`) dials out to PageSpace over a WebSocket; PageSpace
sends signed requests; the daemon decides, runs, and signs the result.

**The mental model is SSH.** Enrolling a machine is installing an authorized key. The controls
that matter are the ones SSH has: who may connect, what the key may do, how fast it can be
revoked, and what the log shows. A per-command prompt is a speed bump, not a boundary; treating
it as the security story is what distorted the earlier design (plan, finding 1). This document
is organised around those four controls.

Everything described here is off unless the deployment sets `LOCAL_ENVS_ENABLED` to the exact
string `true` (`packages/lib/src/services/drive-envs/local-envs-enabled.ts`). The feature is
about to go to general availability in cloud; this is the record of what it is, what it
guarantees, and exactly where those guarantees stop.

## The claim we want, and the claim we can support

The claim we would like to publish:

> "Local Environments let an agent work on your own computer with the same safety as
> PageSpace's cloud sandbox: PageSpace can only ask, your machine decides, and nothing runs
> that you did not approve."

Every clause of that is partly true and none of it is fully true. The claim the merged code
supports:

> "A local environment is an authorized key you install on your own computer. PageSpace can
> request work on it and can never compel it: every request is signed for one operation and
> one set of arguments, expires within a minute, and is refused by your machine unless your
> own policy file allows it. Only the person who enrolled the machine can drive it; drive
> admins can delete and revoke it but never bind to it. Reading and writing files is confined
> to the folders you declared. **Running a command is not confined**: a command you approve
> runs as you, with your credentials and your network, and the approval is remembered per
> program, not per command line. There is no operating-system sandbox and no network egress
> control on your machine. Every request PageSpace signs, and every one it refuses, is recorded
> on the server under the same id the machine writes to its own log, and a request that cannot
> be recorded is not sent. The owner sees that record live and can Stop the machine, which kills
> what it is already running — and PageSpace calls it stopped only on the machine's own
> signature."

The rest of this document is the evidence for the second claim and the reasons the first
cannot be made.

## What is actually different from Claude Code, Codex, Cowork and computer use

The comparison the founder asked for, done honestly. Reproduced verbatim from the plan
(finding 2), including the verdict, because it is the sentence the customer page and the
flag-on decision both rest on.

> It is not "we have no sandbox." It is that five properties combine here that never all
> combine in the comparison tools:
>
> | Property | Claude Code | Codex | Cowork | Computer use | **This bridge** |
> |---|---|---|---|---|---|
> | Human present, watching | yes | yes | yes (live view) | yes | **no** — headless daemon, driven from a browser elsewhere |
> | OS confinement of exec | optional, off | **yes** (seatbelt / Landlock) | **yes** (isolated env, granted folders) | no | **no** ([D-1]) |
> | Egress control | no | yes (network off by default) | limited | no | **no** — the cloud sandbox has an allowlist; the local runner has nothing |
> | Who can drive it | the one user | the one user | the one user | the one user | **potentially other drive members** (`bindPolicy`), and other users' agents via agent-to-agent messaging |
> | Injection source | files in one repo | files in one repo | granted folders | screen | **every page, comment and message on a shared drive, written by anyone** |
> | Server as capability minter | model API only | model API only | model API only | model API only | **PageSpace signs the grants** |
>
> Computer use is "basically full permissions," as the founder says — but the human is at the
> screen. Claude Code without its sandbox is roughly this bridge's `exec`, **minus the person
> watching**. Cowork is the model worth copying: explicit scoped grants at setup, an isolated
> environment so it can run unattended, and a live view of what it is doing.
>
> **Verdict, stated for the posture document:** the feature is not fundamentally unsafe.
> File operations confined to declared roots are comparable to Cowork's folder grant without
> Cowork's isolation. **Unattended `exec` without a sandbox is materially less safe than Codex,
> roughly Claude Code minus the watching human, and more exposed than any of them on one vector
> none of them have** — a prompt injection on a shared page becoming arbitrary code on a
> teammate's laptop, with an open network and that teammate's credentials in the home
> directory.

Two cells of that table have moved since the plan was written, and the table is left as
written so the verdict is quoted rather than re-derived:

- **"Who can drive it."** Closed by [D-6]. `bindPolicy` is the single value `'owner'` in the
  type (`packages/lib/src/env-bridge/decide-bind.ts`), in the row CHECK
  (`packages/db/src/schema/drive-env-local.ts`, migration `packages/db/drizzle/0393_local_env_ga.sql`)
  and in the gate (`decideBind` has no actor role in its input at all). The bridge is now
  single-user on this axis, like the four comparison tools. Section "Owner-only binding" below
  says what this does and does not close.
- **"Egress control — the cloud sandbox has an allowlist."** The cloud sandbox no longer runs a
  named allowlist: both agent sandboxes and human terminals run open egress inside the microVM,
  with the boundary being the microVM's isolation and verified containment
  (`packages/lib/src/services/sandbox/network-options.ts`). The comparison for this bridge is
  therefore not "allowlist versus nothing" but "isolated VM with open egress versus the user's
  own machine with open egress and no isolation". The verdict is unchanged by this; if anything
  it is stronger, because the property the local runner lacks is the isolation, not the list.

## The trust boundary, and what [D-1] accepts

The boundary is stated in the CLI README (`packages/cli/README.md`, "What you are agreeing
to") in the words a user reads, and it is the same boundary this document describes:

> The `roots` in your policy file confine the paths an agent can **name** — the working
> directory it asks for, and the files it asks to read or write. They do **not** confine what
> a program does once it has started. A command approved with a working directory inside a
> root can still read `/etc/passwd`, your SSH keys, or anything else your account can reach;
> it just cannot *ask* the daemon to open them. Actually confining a running process needs
> operating-system sandboxing, which this daemon does not do.

The code says the same thing in the one place it would matter: `decideExecution` confines
every fs-op path and every cwd through `confinePath` (`packages/lib/src/env-bridge/decide-execution.ts`,
`packages/lib/src/env-bridge/confine-path.ts`) and states in its docblock that roots do not
sandbox what a command does once it runs. The runner spawns the resolved program with an
argument array, no shell, `detached: true`, and the scrubbed environment
(`packages/cli/src/env-bridge/exec-runner.ts`); it applies no seatbelt profile, no Landlock
ruleset, no namespace, and no network rule. There is nothing between the child process and the
user's account.

**What [D-1] accepts** (epic page, resolved 2026-09-07 and amended the same day): `exec` is
gated by policy, not confined by path. At the time of the decision the mitigation offered was
that the daemon shows the exact command before it runs; the amendment records that this held
only for the first command per op per session, because approvals were keyed on
`(userId, sessionId, op)`. **That specific defect is closed by wave 2**: approvals are now keyed
on `(envId, userId, op, subject)`, where the subject is the resolved program for `exec` or the
policy root for file operations (`packages/lib/src/env-bridge/approval-subjects.ts` derives it, `decide-approval.ts` matches it,
`packages/cli/src/env-bridge/approvals-store.ts`). The accepted risk now reads accurately as:
**one approval of a program grants execution of that program with any arguments, from any of
the owner's chats, as the owner, for the scope the owner chose (once, until the daemon stops,
30 days by default, or until revoked).** Approving `git status` covers `git push` tomorrow and
does not cover `rm`. Wrappers (`env`, `nice`, `timeout`, `time`, `command`, `nohup`) are looked
through to the program they run, their options consumed. A command line whose programs cannot be
pinned down (`find -exec`, a runner such as `sudo`, `doas`, `xargs`, `exec`, `stdbuf`, `setsid`,
`ionice`, `taskset`, `chrt`, `flock`, `unbuffer`, `chroot`, `nsenter`, `busybox`, `caffeinate` or `arch`; the list is
closed, and **a program approval of a program that runs other programs but is not on it covers whatever
that program runs**) has one subject instead: its exact, normalised line **in that folder, with
that environment** (`exact:<digest>` over cmd, args, resolved cwd and scrubbed env; LEN-4,
LEN-25). The identical request runs again with no prompt; one byte different, another folder or
another environment asks (`approval-subjects.ts`, `exactCommandSubject`). An **indirect** line —
`eval`, `source`/`.`, command or process substitution, a program run by a path, a nested shell
(any name in `NESTED_SHELLS`, the constant the always-ask seatbelt reads its shells from too:
`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `pwsh`/`pwsh.exe`, `powershell`/`powershell.exe`,
`cmd`/`cmd.exe`, and the shells the seatbelt cannot read, `UNREAD_SHELLS`: `csh`, `tcsh`, `mksh`,
`ash`, `yash`, `rbash`, `nu`, `elvish`, `xonsh`, `bash.exe`, `sh.exe`, `pwsh-preview` — only a
system POSIX shell at the top of a direct exec has its `-c` script read
for programs instead; LEN-38), a
wrapper option the reader does not know, `env -i`/`env -`/`env -u PATH` (env then looks the program
up on its own default path), a runner whose target is itself a wrapper, a runner or a replacement
placeholder (`xargs env`, `xargs -I{} {}`, `find … -exec {} \;`), `parallel` (it runs commands built from its input), the same lines with a backslash-escaped wrapper (`\env -i`), a command word that is not a plain name (lower-case letters, digits, `.`, `_`, `+`, `-`) or a builtin — quotes, escapes, braces or globs in it (`b''ash`, `{bash,run.sh}`, `ba?h`) mean the shell runs something other than the word read, or a `PATH`/`LD_*`/`DYLD_*`/`BASH_ENV`/`ENV` assignment
(on the line or in the request's environment) — gets **no** subject at all: it is never
remembered and asks every time an approval is required (LEN-25), because what it runs can change
after the click.

**A lowering is enforced at the signing point (LEN-19, LEN-20).** Ask me and Full access sign the
same operations, so PageSpace marks every command and terminal grant `approvalRequired` unless the
stored level is Full access **and** the machine has signed for Full access on the current socket
(`bridge-client.ts`, `grantNeedsApprovalMark`). A lowering therefore takes effect at the next
signature, not at the machine's next acknowledgement; after a reconnect, a Full access computer
asks until its first acknowledgement on the new socket. Lowering to Files only also ends every
open terminal on the machine and refuses further input to it, and PageSpace refuses terminal
opens and shell input for a computer whose stored level does not allow terminals
(`drive-envs-runtime.ts`, `gateLocalEnvTerminal`).

## Deliberate setup is necessary, and not sufficient

This is the first of the two arguments the reader must leave with (plan, finding 3).

Deliberate setup — the one-time enrollment code shown once in the creation dialog
(`apps/web/src/imago/retained/components/agents/useSpawnSession.tsx`), the keypair generated on the machine
(`packages/cli/src/env-bridge/keypair.ts`), the policy file the enroller scaffolds with the
owner as the only principal and `exec` never pre-approved (`packages/cli/src/commands/env.ts`,
`scaffoldedPolicy`), the computer's **access level** with **Ask me** as the default
(`packages/lib/src/env-bridge/access-level.ts`) — bounds **who** may ask and **what** they may ask for,
at grant time.

It does not bound what an injected instruction does at **run** time. Those are two different
moments. For file operations inside roots the run-time blast radius is the roots themselves,
so deliberate setup is sufficient and file work may run headless (Tier A). For `exec` the
blast radius is the user's account, so deliberate setup alone leaves the cross-user injection
path open. That is why Cowork can be headless and Claude Code needs a watching human, and it is
why at GA **`exec` is never headless**: every command class needs the owner's click in the chat
(Tier B, next section).

## The layer that stands in for the sandbox

The second argument (plan, finding 4). The design is a three-way intersection: the machine
advertises an operation, PageSpace's server policy allows it, and the owner's policy file
allows it. When the plan was written none of the server half existed; wave 1 made it
load-bearing. The table below is the state of every layer **as of the merged code**, not as
designed.

| Layer | Where | Load-bearing at `18d98c06e`? |
|---|---|---|
| Cloud opt-in flag | `packages/lib/src/services/drive-envs/local-envs-enabled.ts`; consulted first in `decide-bind.ts`, `decide-sign.ts`, and each route in the next section | **Yes.** Off means the routes answer 404 and the socket closes 1008. |
| Code-execution kill-switch and tier gate | `packages/lib/src/services/sandbox/can-run-code.ts` (`CODE_EXECUTION_ENABLED`, payer tier, drive edit access); its result is an input to `decideBind` | **Yes**, for binding. A local env cannot widen what `canRunCode` refused. |
| Owner-only binding ([D-6]) | `packages/lib/src/env-bridge/decide-bind.ts`; assembled by `packages/lib/src/services/drive-envs/local-env-gate.ts`; called at spawn from `packages/lib/src/services/agent-workspaces/agent-workspaces.ts` (`substrate === 'local'` branch) via `apps/web/src/lib/drive-envs/drive-envs-runtime.ts` (`gateLocalEnvBind`) | **Yes.** Structural: `'owner'` is the whole set in type, CHECK and gate. |
| Access level written at mint, and the server policy derived from it | `apps/web/src/app/api/drives/[driveId]/envs/route.ts` (POST, `accessLevel`; the per-operation `serverPolicy` is no longer accepted from a client — a stale one is answered 400); `packages/lib/src/services/drive-envs/drive-envs.ts` (`accessLevelOps`, written in the same step as the level); `packages/lib/src/services/drive-envs/drive-envs-store.ts`; columns `accessLevel`, `effectiveAccessLevel` and `agentExceptions` in `packages/db/src/schema/drive-env-local.ts`, added by migration `packages/db/drizzle/0405_local_env_access_levels.sql` with no data migration | **Yes.** |
| Server policy enforced at signing | `packages/lib/src/env-bridge/decide-sign.ts`, consulted in `EnvBridgeClient.sendGrant` (`apps/web/src/lib/env-bridge/bridge-client.ts`) **before** `signGrantFrame`; a refusal never touches the key and is written to the security audit log | **Yes.** This is the server's forced-command. The daemon's permissive constant is retired; the constant that remains (`packages/cli/src/env-bridge/dispatcher.ts`, `SERVER_POLICY_CARRIED_BY_SIGNATURE`) is documented as satisfied by the signature, not as a policy. |
| Access level, and the per-agent exceptions, editable by the owner only | `apps/web/src/app/api/drives/[driveId]/envs/[envId]/route.ts` (PATCH `{ accessLevel }` and `{ agentExceptions }`: a signed-in session only — a token is refused 403 — with the owner checked by the row before any rule about the level); `setAccessLevel` and `setAgentExceptions` are compare-and-sets on `(envId, ownerId, revokedAt IS NULL)` in `drive-envs-store.ts` | **Yes**, at the API and in the settings UI (Classic and Imago). The signing allow-set is derived from the level in the same write and is never taken from a caller, at create or after; the per-operation `serverPolicy` PATCH is gone. Ask me is offered only while the computer is at Full access; one already stored stays when the level is lowered — it does nothing at any other level and applies again when the computer returns to Full access — so only a NEW Ask me off Full access is refused (`.../envs/[envId]/route.ts`). |
| Useless bind refused at bind time | `no_server_ops` last in `BIND_DENY_ORDER` (`decide-bind.ts`) | **Yes.** |
| Per-request signed grant, bound to the frame | `packages/lib/src/env-bridge/grant.ts` (`verifyGrant`: env, op, `argsHash`, TTL ≤ 60 s, skew, expiry, signature, nonce — in that order); `apps/web/src/lib/env-bridge/grant-signer.ts` (signs with the key the enrollment pinned); `packages/lib/src/env-bridge/grant-args.ts` (the one projection both sides hash) | **Yes.** |
| Replay refusal across daemon restarts | `packages/cli/src/env-bridge/nonce-store.ts` (`grantPredatesDaemon`) | **Yes.** |
| Machine-held identity and proof-of-possession tokens | `packages/cli/src/env-bridge/keypair.ts`; `packages/lib/src/env-bridge/challenge.ts`; `apps/web/src/app/api/env-bridge/token/route.ts` | **Yes.** The private key is generated on the machine and never printed or sent. |
| Socket bound to the enrollment | `apps/web/src/app/api/env-bridge/ws/route.ts` (token `resourceId` → `drive_env_local` row: enrolled, not revoked, owned by the token's user; hello verified under that row's pinned key) | **Yes.** |
| Outbound-only daemon | `packages/cli/src/env-bridge/ws-client.ts` (a grep test pins that nothing in the folder listens) | **Yes.** |
| Machine policy: principals, mode, ops, roots, env allowlist, caps | `packages/cli/src/env-bridge/policy.ts` (ownership and mode bits checked; anything untrustworthy is deny-all); `decide-execution.ts` | **Yes.** |
| Path confinement (file operations only) | `packages/lib/src/env-bridge/confine-path.ts`; `packages/cli/src/env-bridge/path-probe.ts` (the injected `realpath`/`isSymlink` probe, and `createStatMode` beside it); `packages/cli/src/env-bridge/fs-runner.ts` (`O_NOFOLLOW`, `dev`/`ino` re-check on the open handle) | **Yes, for fs ops.** Not a sandbox for `exec`. |
| Sensitive-write escalation (Tier A is not a free pass) | `packages/lib/src/env-bridge/classify-write.ts` (the pure classifier and its seven reasons); called from `packages/lib/src/env-bridge/decide-execution.ts` on the CONFINED paths, before the `preapproved` short-circuit; the file-level approval subject in `packages/lib/src/env-bridge/approval-subjects.ts` (`file:<path>`); the mode threaded into the decision by `grant-args.ts` (`writeModes`, inside `canonicalizeArgs`); rendered by `apps/web/src/imago/retained/components/ai/shared/chat/env-approval/EnvApprovalCard.tsx` and `packages/cli/src/env-bridge/ask.ts` | **Yes, and it is what makes the two tiers hold at all.** Confinement answers WHERE a write lands, never WHAT it says: before this, an injected page could have the owner's own agent write `.git/hooks/pre-commit` mode `0o755` inside a declared root, headless, and the next `git commit` ran it as the owner — bypassing the Tier B click entirely. A recognised write is now an **ask**, never a deny, so ordinary writes still run headless and a false positive costs one click; approving one covers that FILE, not the root. The executable question is asked of the **resulting** mode, not the requested one (Codex P1 on the first cut): `fs-runner.ts` chmods only when the request names a mode, so a mode-less overwrite of an already-executable `bin/tool` used to stay Tier A and replace a command that later runs as the owner. The existing mode comes from an injected `statMode` probe (`packages/cli/src/env-bridge/path-probe.ts`, `createStatMode`), called only for `fs_write`, only after confinement, and only for a path whose write names no mode — so it always runs on a resolved real path inside a root; it throws nothing (any error reads as "no existing file"), and `decideExecution` memoises it so the escalation and the approval subject cannot disagree about one request. **Its limit is real and is not a detail** — see R-13: the list can never be complete, and a write to ordinary source the owner later builds is still execution. |
| Write-mode and file-count limits | `packages/lib/src/env-bridge/frame-codec.ts` (`fileMode` masks to `0o777`; `MAX_FS_WRITE_FILES`) | **Yes.** setuid, setgid and the sticky bit are refused at decode rather than escalated — not something to put in front of an owner in a chat card — and one write grant cannot carry more files than a person can read. `0o755` decodes and is escalated by the classifier instead. |
| Environment scrubbing | `packages/lib/src/env-bridge/scrub-env.ts` (owner allowlist plus a hard-deny backstop); `exec-runner.ts` refuses to spawn with a hard-denied variable | **Yes.** |
| Owner's click on every `exec` class (Tier B) | `packages/cli/src/env-bridge/challenge-store.ts` (the machine freezes the exact request); `apps/web/src/lib/ai/tools/env-approval-tools.ts` (`request_env_approval`, injected only when the session is bound to a local env — `apps/web/src/lib/ai/core/local-env-binding.ts`); `apps/web/src/app/api/env-bridge/approvals/[challengeId]/route.ts` (the click, checked against `drive_env_local.ownerId`); `dispatcher.ts` (byte-compare against the frozen request before anything runs) | **Yes, as the default the enroller establishes — not as a rule the daemon enforces against its owner.** `scaffoldedPolicy` never writes `exec` into machine `ops`; but while the computer's level in PageSpace is **Full access**, a policy file that lists `exec` — in any mode but deny — makes a command `preapproved_op` in `decideExecution` (`decide-execution.ts`, the `preapproved` branch, which holds for commands only at Full access: LEN-8) and it runs with no challenge and no click. Honoured on purpose: the owner's machine, the owner's deliberate edit — the same principle wave 1 applied to a hand-edited `principals` list. A loud warning at `env connect` / `env policy` when `exec` is in machine `ops`, in `ask` mode too since LEN-7 (`exec_allowlisted`). Register entry R-11. Where the click applies, the authorization never passes through the model: it is an authenticated request, signed by the server as an `approvalIntent`, verified by the machine. |
| **The click is the signed-in owner's** (ADR 0010) | `apps/web/src/app/api/env-bridge/approvals/[challengeId]/route.ts` (the env OWNER by the row, session + CSRF; the body is the decision and the scope, and the schema is strict — the one tolerated field is `assertion`, which a client that predates this decision still sends and which is never read); `packages/cli/src/env-bridge/dispatcher.ts` (the challenge lookup, the principal, the grant's `argsHash`, the expiry, and the normalized byte-compare through `decideExecution`, all before anything runs); `EnvApprovalCard.tsx` (the POST) | **Yes, with an accepted consequence (R-13).** Being signed in as the machine's owner is what stands behind a click; nothing asks the owner to re-authenticate. The machine still runs only the exact request it froze: a re-issue that differs by an argument or by a write's bytes, arrives after its expiry, names a challenge it never froze, or comes for another user is refused. Accepted: a server holding the signing key and standing where the daemon dials can answer a card for a request the machine itself framed. |
| Durable approvals, machine-authoritative | `packages/cli/src/env-bridge/approvals-store.ts` (`~/.pagespace/env-approvals.json`, 0600, owner-only, re-read per decision); `decide-approval.ts` | **Yes.** The server can revoke one (`apps/web/src/app/api/drives/[driveId]/envs/[envId]/approvals/[approvalId]/route.ts`, over the signed revoke frame, 200 only on the machine's signed ack) and cannot write the approvals file. The one way it can add one is the accepted consequence (R-13): a click it signs for a request the machine itself froze — and the approvals the machine holds, that one included, are listed in its signed hello and so appear in the approvals list after a reconnect (LEN-36), revocable there, within the bounds R-13 states (the newest 200 per computer that fit in 512 KiB, the newest 500 per account). |
| Machine-signed results | `packages/lib/src/env-bridge/machine-signatures.ts`; `apps/web/src/lib/env-bridge/result-verifier.ts`; an unverified result is never delivered | **Yes**, for `exec` and fs results, `grant_denied` and `pty_opened` (which carries the machine's half of the PTY key exchange). PTY stream frames are authenticated by the per-session channel MAC instead — see [D-2]. |
| Revocation, server side | `packages/lib/src/services/drive-envs/local-env-revoke.ts` and `apps/web/src/lib/env-bridge/revoke.ts`: stamp `revokedAt` (CAS), revoke every `env:bridge` session, close the live socket 1008; `decideSign` and the token route refuse the enrollment from then on | **Yes, immediate and unconditional.** DELETE on a local env revokes the machine first (`envs/[envId]/route.ts`). |
| Revocation, machine side | the signed `revoke` frame (`revoke.ts`, `buildRevokeFrame`) is pushed only over a live socket **on this replica**; the daemon deletes its key on a verified frame (`ws-client.ts` reducer effect `deleteKey`); Ctrl-C and `env disconnect` kill every process group the daemon started (`exec-runner.ts`, `killAll`) | **Best-effort, and reported as such** (`notifyMachineOfRevoke` returns `no_live_socket` when the machine is offline or held by another replica). In that case the machine keeps an inert key: every reconnect is refused (`token/route.ts`, `revoked` → 410) and the daemon retries forever until stopped locally. The key is removed only by hand. |
| Audit, machine side | `packages/cli/src/env-bridge/audit-log.ts` (one JSON line per decision, keyed by `grantId`, and — since hardening A — naming the file paths an fs op touched: the confined real paths on an allow, the requested ones on a refusal) | **Yes, but fail-open**: a failed write is swallowed and reported once to daemon stderr. Register entry R-1. |
| Audit, server side, per grant | `packages/db/src/schema/drive-env-grant-audit.ts` (its own table, not the hash-chained log, because a row is written at sign and UPDATED at result); `packages/lib/src/services/drive-envs/grant-audit-store.ts`; written by `bridge-client.ts` (`recordSign` before the frame goes out, `recordRefusal`, `recordResult`) | **Yes, and fail-CLOSED at sign time.** A sign-time row that cannot be written throws `audit_unavailable` and **the grant is never sent** (`bridge-client.ts`, the `recordSign` try/catch: "Grant audit row could not be written; grant NOT sent"). The result-time update cannot un-run anything, so its failure is logged and the row stays `signed`. `resultAt IS NULL` on a signed row is exactly "running now". The `grantId` join now has both sides. |
| Stop / Resume | `PATCH .../envs/[envId]` with `{ paused }`, env owner only (`apps/web/src/app/api/drives/[driveId]/envs/[envId]/route.ts`); `setEnvPaused` stamps `pausedAt`, which `decide-sign.ts` now consumes as its reserved `paused` deny; `apps/web/src/lib/env-bridge/pause.ts` signs a `pause` frame under its OWN domain (`pause/v1`, over `{envId, enrollmentId, keyId, issuedAt, pausedAt}`) so it can never be replayed as a revoke; the daemon kills every process group it started, drops every pending challenge, and acks with a machine-signed `pause_result { envId, pausedAt, killed }` (`packages/cli/src/env-bridge/dispatcher.ts`) | **Yes.** The daemon also latches: `pausedAt` is recorded before anything is killed and every grant whose `iat` is at or before it is refused `paused`, re-checked after every await and immediately before any runner (`dispatcher.ts`, `predatesPause`). A grant issued after the pause is itself the proof of Resume. **Limit:** a Stop issued on a replica that does not hold the socket returns `no_live_socket` and is re-sent by the holding replica on its next heartbeat, so a cross-replica Stop is bounded by one ping interval (`ENV_BRIDGE_PING_INTERVAL_MS`, 30 s); and an unacknowledged send is reported as unacknowledged, never as stopped. |
| Live activity view | `apps/web/src/lib/websocket/env-activity-events.ts` — one `env:activity` event per audit row, at sign and again at result, fanned out to exactly ONE room: `user:<ownerId>:sessions`. Read routes `GET .../envs/[envId]/activity` and `GET /api/env-bridge/activity`, both owner-only by the row; UI in `apps/web/src/imago/retained/components/agents/EnvActivityPanel.tsx` | **Yes.** The payload names a command (`summary`), so the audience is the machine's owner and no drive room ever — the live feed is deliberately no wider than the owner-only read. |
| Settings surface | Drive settings → Environments (`apps/web/src/imago/ui/settings/drive-environments/drive-environments.tsx`, the page a `no_server_ops` refusal points at: status and access level on one line, ONE control for the level, per-assistant exceptions, effective capability, activity, Stop/Resume, Revoke); Account → Local environments (`apps/web/src/imago/ui/settings/assistant-environments/assistant-environments.tsx`): every machine the caller owns across every drive, its activity, and every approval in force, each revocable | **Yes.** The account routes (`GET /api/env-bridge/machines`, `/approvals`, `/activity`) are owner-only *by construction* — they select on `drive_env_local.ownerId = caller` and take no id to check. This is [D-5] subsumed. |
| Approval mirror and the revoke that cannot be lost | `packages/db/src/schema/drive-env-approvals.ts`, `packages/lib/src/services/drive-envs/approval-mirror-store.ts` (visibility and revocation only — a source-scan test pins that nothing here can send an approval TO a machine); an owner's revoke is `revokePending` until the machine's SIGNED ack, and `listUnacknowledgedRevokes` is replayed on the daemon's next hello before any grant for that env is signed (`ws/route.ts`) | **Yes, and it BLOCKS.** While a replay leaves a revoke unacknowledged the env is refused every grant, typed `revoke_pending` (`bridge-client.ts`), so the window in which a machine still holds what the owner revoked is never a window in which it is asked to use it. |
| The approvals list shows the approvals the machine holds (LEN-36) | The signed `hello` carries `approvals: { complete, entries }` — every approval the machine would honour for THAT env at connect (the approvals file is machine-wide, so rows of another env it is enrolled in are left out), one entry per approval id (id, user, op, scope, up to 8 subjects, created, expires), at most 200 and at most 512 KiB of UTF-8, newest first — over either bound it says the list is not `complete` (`packages/lib/src/env-bridge/held-approvals.ts` `heldApprovals`, called from `packages/cli/src/commands/env/connect.ts` over the approvals store's `entries()`); covered by the hello signature (`machine-signatures.ts`). On an authorized hello `ws/route.ts` calls `reconcileEnvApprovals` → `ApprovalMirrorStore.reconcile` → the pure `reconcileApprovalMirror` | **Yes, one direction only.** The server ADDS a held approval it has no row for as `origin: 'computer'` (the list says **Found on the computer**: made at the terminal prompt, a lost row, or one a compromised server minted — R-13), takes the machine's expiry for a held row (restoring one an earlier sync or a restart hid), and — only when the list is `complete` — removes rows the machine no longer holds: a found row is deleted (it records nothing but what the machine said, so a daemon cannot grow the table by reconnecting with fresh ids), a click row is expired and kept, and only if it was written before the hello arrived (a click recorded while the sync runs is never dropped by the older list). An entry the server's schema would refuse is left out by the daemon and the list marked incomplete, so one odd row in the file can never stop the computer connecting. A revoked row is never touched: the revoke replay owns it. A list from a daemon process a newer hello has already replaced is not applied: the env's recorded epoch is read FOR SHARE inside the reconcile's transaction, so the check and the writes are one step. A failed reconcile is audited with the error's class and SQLSTATE only — never its message, which would carry the paths into the audit chain. Nothing travels the other way: the hello is a machine frame, the daemon only READS its store for it, and no server frame carries an approval (both pinned by source-scan tests). It runs in the background and never delays or blocks the connection; a failure is audited (`env_bridge_approvals_reconcile_error`) and the next hello tries again. **Limits:** a machine holding more than 200 approvals (or more than fit in 512 KiB), or one whose file holds an entry the schema would refuse, sends what fits and marks the list incomplete, so an unmirrored approval it left out stays out of the list and nothing is removed on that hello; the account listing shows at most the newest 500 approvals across all of an owner's computers, and says when it is full that older ones may be missing. Removal on the computer itself is described in R-13. **Disclosure:** the server now learns of terminal-prompt approvals too — program paths, folders, file paths and an exact-command digest, never file content and never a command's arguments in plain text. The digest is an unkeyed SHA-256 over the command, its arguments, working directory and environment, so a server can confirm a GUESSED command line against it offline; it cannot read one it cannot guess. |
| Session approvals die with the process | `daemonEpoch` — a random id per daemon PROCESS, attested inside the signed `hello` bytes (`packages/lib/src/env-bridge/machine-signatures.ts`, `frame-codec.ts`); `expireSessionEnvApprovalsForOtherEpoch` on hello (`ws/route.ts`) | **Yes.** A restart changes the epoch and expires every session-scoped approval the mirror held for the old one; a reconnect does not. |
| The exec-allowlisted warning ([D-7]) | `packages/lib/src/env-bridge/policy-warnings.ts` (`exec_allowlisted`), printed by `env connect` (and audited there as `policy_warning:exec_allowlisted`) and by `env policy` | **Yes, in any mode but deny, and for Full access alone.** See R-11: the warning fires on `mode !== 'deny' && ops.includes('exec')`, which is exactly the policy `decideExecution` treats as pre-approving commands — at Full access (`decide-execution.ts`, `preapproved`). At any other level a policy pre-approves commands in no mode. |
| The home-root warning | `packages/lib/src/env-bridge/policy-warnings.ts` (`root_is_home`), printed by `pagespace env enroll` (while the owner is at the keyboard), `env connect` and `env policy`, and audited at connect as `policy_warning:root_is_home` | **Loud, never refusing** — the same [D-7] principle. `enroll` scaffolds `roots: [cwd]` and `policy-types.ts` refuses only `/` and `..`, so enrolling from `$HOME` silently scopes an agent to every project at once, with no click for file operations. A write into a credential folder such as `~/.ssh` is on the always-ask list and asks at every level (LEN-9), which the warning says. `connect` now audits every warning CODE rather than special-casing one. |
| Effective-capability display (`intersectCapabilities`) | `packages/lib/src/env-bridge/intersect-capabilities.ts`, shown on the drive settings Environments page | **Informational, never load-bearing.** The enforcing three-way check runs inline in `decideExecution`; this is the display of it, and the page states the machine's own policy file as unknown to the server. |
| A CLOUD env reaches by `canRunCode` PARITY | `packages/lib/src/env-bridge/decide-env-reach.ts` (the `substrate === 'sprite'` arm, keyed on the injected `mayRunCodeInEnvDrive`); computed by `apps/web/src/lib/ai/tools/sandbox-tools-runtime.ts` calling `canRunCode({ userId, driveId: env.driveId })`, and applied per DISTINCT drive in the discovery read (`apps/web/src/lib/drive-envs/drive-envs-runtime.ts`) | **Yes, and it is `canRunCode` VERBATIM — never re-derived.** The drive permission is the visibility: there is no per-env opt-in for a cloud env because there is no owner to give one. Re-checked on EVERY call, so losing drive edit access, or the kill switch going off, refuses the next call even with a session already held. A drift-guard test asserts the reach verdict never diverges from the in-drive code-exec verdict, in either direction. The candidate SQL narrows to drives the person owns or has ACCEPTED membership of, and that relationship is a candidate filter, never the authorization answer (the trap PR #2609 hit). |
| Visibility to the owner's assistants — a LOCAL-machine fact | `drive_envs.visibleToGlobalAssistant` (NOT NULL, DEFAULT false; `packages/db/src/schema/drive-envs.ts`); a local computer CREATED now is written visible from the start (`packages/lib/src/services/drive-envs/drive-envs-store.ts`, `createIfUnderLimit`; the founder's decision of 2026-12-04), because the assistant could not see a computer its owner had just paired; switched off or on again only by the env OWNER through `PATCH .../envs/[envId] { visibleToGlobalAssistant }` (`apps/web/src/app/api/drives/[driveId]/envs/[envId]/route.ts` → `setGlobalAssistantVisibility`, a compare-and-set whose owner predicate is a correlated EXISTS on `drive_env_local`). Rows that existed before keep their stored value; there is no migration. | **Yes.** Visibility is never authority: who may drive a local machine is still its enrolling owner alone, and `decide-env-reach.ts` checks both. |
| Drive agreement on an env-bound session — **now two code branches, not a database CHECK** | `packages/lib/src/services/agent-workspaces/agent-workspaces.ts` (`spawnAgentSession`): `substrate === 'local'` → `gateLocalEnvBind` (owner-only, [D-6]); every OTHER substrate → `env.driveId === driveId`, unchanged. The database constraint `agent_workspaces_env_needs_drive_check` is **DROPPED** (migration `packages/db/drizzle/0393_local_env_ga.sql`); `packages/db/src/schema/agent-workspaces.ts` carries the argument where it used to sit | **Yes — and this row exists because the guarantee MOVED.** It used to be a database CHECK (`envId IS NULL OR driveId IS NOT NULL`), which is the kind of thing that cannot be got wrong; it is now two branches in one function, which can. That trade is deliberate and is the only way to express the distinction the CHECK could not — see the prose below and R-18. The SPRITE half is not weakened: a driveless session is still refused a Sprite env, and the service's matrix pins that negative directly rather than inferring it. The LOCAL half rests entirely on `decideBind`'s owner-only `bind_policy`, which is why the same matrix pins a non-owner refusal with AND without a drive. |
| Only the GLOBAL assistant reaches a persistent environment | `packages/lib/src/env-bridge/decide-env-reach.ts` (`conversationMayReachPersistentEnvironments`, and `not_global` first in `ENV_REACH_DENY_ORDER`); `conversationKind` on `SandboxActorContext`, resolved from the chat source in `apps/web/src/lib/ai/tools/sandbox-tools-runtime.ts` | **Yes, and it fails CLOSED** — only an explicit `'global'` chat source is global; anything else, including a surface that did not say what it is, reads as `'page'`. The promise the product makes is specifically about the dashboard assistant (the column, the settings toggle and the changelog all say so), and nothing enforced it before: the tool registry is built ONCE per process and shared by every turn, so no tool object can tell a dashboard turn from a page turn. The rule lives in the pure decision because there are TWO call sites — discovery and resolution — which must not drift. A page conversation still reaches its own sandbox; this narrows persistent environments, not code execution. |
| Optional, opaque explicit environment id | `sandbox-tools.ts` resolves omission to the conversation’s own address. `environmentIdSchema` validates explicit ids. `productionResolveEnvironmentTarget` checks the actual drive and machine. | An unavailable bound or explicit target is refused without switching machines. The runner requires a resolved target. |
| A LOCAL env is authorized on machine OWNERSHIP, not drive membership | `apps/web/src/lib/ai/tools/sandbox-tools.ts` (`SandboxPayerCoordinates.gateDriveId` — absent for a local target, so the gate runs without a drive) and `packages/lib/src/services/drive-envs/env-provision-deps.ts` (`gateLocalEnvForRequester` calls `canRunCode` with no `driveId`) | **Yes, and it is a NARROWING of what is checked, not of what is enforced.** `canRunCode` keeps two independent legs; only the actor's drive-EDIT-ACCESS leg is dropped, and only for a local env, because [D-6] already makes binding owner-only and `decideBind` decides it immediately after. The kill switch and the PAYER's tier leg (the env's drive owner) both still run. The env's drive stays the BILLING coordinate. See R-19 for the consequence. |
| The result says where it ran | `nameEnvironmentOnResult` (`packages/lib/src/services/sandbox/tool-runners.ts`), stamped once at the tool boundary in `sandbox-tools.ts` onto every result AND every refusal that got far enough to resolve a target | **Yes, as visibility rather than as a gate.** Both fields come from the server's resolved row, never echoed from the model's input, so a mis-addressed call cannot have its own belief read back to it. It records nothing new — `drive_env_grant_audit` already carries `envId` — it surfaces what is recorded, without opening an audit log. |
| OS confinement of `exec` | none | **Does not exist.** Post-GA task `bos8qmmwx4kkbx7v7huw3hhi`. |
| Egress control on the machine | none | **Does not exist.** Owned by the confinement task. |

In SSH terms, as of the merged code: the key is installed, there is a forced-command (the
server signs only allowed ops), the restricted shell is the owner's policy file plus the click,
and the server-side log records refusals but not yet what it granted.

## What `LOCAL_ENVS_ENABLED` exposes

With the flag off, none of the following exists: the routes answer `404 Not found`, the socket
is closed `1008 Not available`, `decideBind` and `decideSign` refuse `flag_disabled` before
evaluating anything else, and the creation dialog does not offer "This computer"
(`apps/web/src/app/api/ai/page-agents/multi-drive/route.ts` reports the flag to the client).
Boot refuses the flag without a signing key (`packages/lib/src/config/env-validation.ts`).
With the flag on, these surfaces exist:

1. **`POST /api/drives/[driveId]/envs` with `substrate: 'local'`**
   (`apps/web/src/app/api/drives/[driveId]/envs/route.ts`) — drive owner or admin creates the
   env, choosing its `accessLevel` (Ask me when none is given; the server policy follows from it).
   Choosing a level takes a signed-in session, exactly as changing one does: a token may create a
   computer at the default and is refused 403 `session_required` when it names a level. The
   creator becomes `ownerId`; returns the one-time enrollment code once.
2. **`POST /api/drives/[driveId]/envs/[envId]/enrollment-code`**
   (`.../enrollment-code/route.ts`) — a replacement code, only while no machine has enrolled;
   never after.
3. **`POST /api/env-bridge/enroll`** (`apps/web/src/app/api/env-bridge/enroll/route.ts`) —
   unauthenticated by design: the code is the credential. Pins the machine's public key,
   returns the server public key, `ownerId`, the server policy and the computer's `accessLevel` —
   and nothing about the owner's passkeys (ADR 0010). Rate-limited, audited.
4. **`GET`/`POST /api/env-bridge/token`** (`.../token/route.ts`) — challenge, then
   proof-of-possession; mints a short-lived `env:bridge` token. Rate-limited per IP and per
   enrollment; every refusal audited.
5. **`GET`/`POST /api/env-bridge/approvals/[challengeId]`**
   (`.../approvals/[challengeId]/route.ts`) — the Tier B card reads the frozen request; the
   click answers it. Owner only (`drive_env_local.ownerId`); a drive admin is 403 `not_owner`,
   audited.
6. **`UPGRADE /api/env-bridge/ws`** (`.../ws/route.ts`) — the daemon's outbound socket. Token
   must be `env:bridge`, bound to this env, whose row is enrolled, unrevoked, and owned by the
   token's user; the first frame must be a `hello` verified under the pinned key.

Plus **the bind path**: a session spawn whose bound env is local runs `gateLocalEnvBind`
(`agent-workspaces.ts` → `drive-envs-runtime.ts` → `local-env-gate.ts` → `decideBind`), and
every tool call on it reaches the machine only through `sendGrant` (`bridge-client.ts`), which
runs `decideSign` first.

The approval-revoke route (`.../envs/[envId]/approvals/[approvalId]/route.ts`, DELETE) and the
env PATCH/DELETE routes are not flag-gated themselves; they act on rows that can only exist
when the flag was on, and they refuse a non-local env.

## Wire-protocol note (wave 3)

The signed `hello` now **requires** `daemonEpoch` (`frame-codec.ts`: the field is
non-optional in the schema, and `machine-signatures.ts` folds it into the signed bytes). A
daemon built before wave 3 does not send it, so its hello fails to decode and it **cannot
connect**. This is a breaking protocol change with no negotiation and no version fallback.
It is acceptable only because `LOCAL_ENVS_ENABLED` is off in every deployment, so no
enrolled machine exists anywhere to break; it would not be acceptable after GA. Once the
flag is on, any later change to the hello bytes needs a version field and a migration path.

## Per-decision rationale

- **[D-1] `exec` is policy-gated, not path-confined.** Confining a running process is a
  runner-level sandbox, not a pure-core change; adopting it later is the post-GA confinement
  task. The cost is the verdict above. The amendment's specific defect is closed (approvals
  keyed on the program, not the session).
- **[D-2] PTY is a session-bound channel.** **RESOLVED (M2): per-session HMAC derived at
  `pty_open`** (`packages/lib/src/env-bridge/pty-channel.ts`). The server puts an ephemeral
  X25519 public key in `grant_pty_open`, inside the grant's `argsHash`, so the server-signed
  grant names the exact exchange it authorizes. The machine answers with `pty_opened`
  carrying its own ephemeral key, signed under the enrolled machine key like every other
  result (invariant 7). Both ends derive one HMAC-SHA256 key per direction with HKDF over the
  X25519 secret, salted with the grant id, the session id and both public keys. Every later
  frame — `pty_data`, `pty_exit` from the machine; `pty_input`, `pty_resize`, `pty_kill` to
  it — carries a strictly increasing per-direction `seq` and a MAC over its canonical
  payload. A receiver accepts exactly the next `seq` and ends the session on any refusal, so
  a frame cannot be injected, dropped, reordered, replayed, moved to another session, or
  turned from output into an exit. A low-order (all-zero) agreement yields no keys. The
  ephemeral private keys never leave the process that minted them and the channel keys never
  travel. Opening a terminal is an **ask** in `ask` mode — `approvalSubjects` is null for
  `pty_open`, so no durable approval covers one — unless the owner writes `pty_open` into
  machine `ops`, which `env connect` / `env policy` warn about (`pty_preapproved`). In
  `allowlist` mode there is no prompt: a terminal opens only when `pty_open` is in `ops`.
  Confidentiality of the stream is TLS's, as for every frame.
- **[D-3] A local machine is a substrate of an environment**, created in the ordinary
  environment-creation flow; the dialog is the only place the enrollment code is shown.
- **[D-4] A global assistant cannot reach any environment.** **RESOLVED 2026-09-12** — it can
  now reach any environment its owner has made VISIBLE to it, naming the target on every call.
  The blocker was structural (`drive_envs.driveId` is NOT NULL, so a driveless session had no
  drive to match) and what removed it was [D-6]: for a LOCAL env the owner-only bind gate is
  already the ownership check, so relaxing the drive comparison for that substrate removed a
  redundant scoping check rather than introducing a new ownership one. A Sprite env keeps the
  comparison, because it has no owner of its own. See the section below.
- **[D-5] A per-user "may my machines be used" setting.** Deferred; subsumed by the account
  settings page (wave 3).
- **[D-6] A machine is driven by its owner only.** Structural. It closes the multi-principal
  axis of the comparison. It does **not** close the cross-user injection path — see next.

## The two remaining risks

**1. Cross-user prompt injection reaching the machine.** Every page, comment and message on a
shared drive is written by other people, and the owner's own agent reads them. Owner-only
binding fixes who may *ask*; it does not fix what the owner's agent *read* before asking. An
instruction planted on a shared page can steer the owner's agent into requesting a command on
the owner's machine. **Mitigation: the owner's click on every `exec` class, in the chat**, on a
card showing the exact normalised command, working directory, environment and limits the
machine itself froze and signed (`challenge-store.ts`, `env-approval-tools.ts` and its wire contract `approval-wire.ts`,
`approvals/[challengeId]/route.ts`, `dispatcher.ts`).

**The click is the signed-in owner's, and nothing more (ADR 0010).** Until 2026-12 it carried
a WebAuthn assertion from a passkey pinned at enrolment ("hardening B"); the founder ruled
re-authentication out of the flow of work. What protects the owner is unchanged and lives on
the machine: it looks the challenge up, compares the re-issued request against the one it
froze — argument by argument, and by the grant's `argsHash`, which covers a file write's
bytes (that second half is new; before it a re-issue with different content for the same path
and mode passed the compare) — and refuses an approval that arrives after its expiry, names a
challenge it never froze, or comes for another user. A remembered approval covers exactly the
programs or the command line the owner was shown, for the scope they chose: this chat, until
the daemon stops, 30 days, or until they revoke it. **The accepted consequence is R-13:** a
server holding the signing key and standing where the daemon dials can send a grant, read the
challenge id and frozen request out of the daemon's own `ask_pending` reply, and answer the
card. The scope is its word too — signed with the same key and bound to nothing on the
machine — so it can also make the approval standing. It is bounded: such a server can only
ever obtain a request the machine itself framed — it cannot invent one or alter one, and a
remembered approval covers exactly the programs or the command line of that request — and
every grant, refusal and result is audited on both sides. A standing approval adds nothing
while the server is compromised (it can approve each request as it comes); what it adds is
persistence: it stays on the machine after the server is recovered, until the owner revokes
it. Three limits
of the click as a mitigation, stated plainly: (a) once a program is approved, a later steered command that runs only approved
programs runs with no click, with whatever arguments the steered agent chose (the README says
this to the user; `decide-approval.ts` is the code); (b) the click asks the owner to judge a
command line, and a hostile command line can be made to look ordinary; and (c) an owner who puts a computer on **Full access** removes the click for that computer
except for the always-ask list (ADR 0011), and a CLI policy file that lists `exec` does the
same at Full access in `ask` mode too — the daemon says so in one line at start, and
`pagespace env policy` shows what the file would apply at Full access. A fourth
limit is now closed at its worst point and stated as R-13: the same injected page used to be able
to skip the click entirely by asking for a FILE write — `.git/hooks/pre-commit`, mode `0o755`,
inside a declared root — which the owner's next `git commit` then ran. A recognisable write of
that kind is now escalated to the same card (`classify-write.ts`), naming the file and the
reason; a write to ordinary source the owner later builds still is not, and cannot be. Not a
mitigation: agent-human permission parity, because the owner can read the shared pages too. The injection
case is the one exit-gate test that proves the verdict rather than asserting it
(task `banj4poxtulz6g68ai42y666`).

**2. Open egress.** A command on the user's machine can reach anything that machine can reach,
with whatever credentials sit in the home directory. There is no mitigation on the machine
without confinement; `exec-runner.ts` spawns the process and applies no network rule.
**Accepted for GA**, with the Tier B click as the only control and the confinement task
(`bos8qmmwx4kkbx7v7huw3hhi`, seatbelt on macOS and Landlock on Linux, denying network except an
allowlist) as its owner. Until that lands, the README's advice is the control: run the daemon as
an ordinary user on a machine, or an account, that does not hold secrets you would not hand to
whoever is driving the agent.

## The global assistant reaches environments it may see

Added 2026-09-12 (phase `de301c773t025ivjwf5ygtlb`). The founder's ask, in their words: *"if
I'm at my dashboard I should be able to talk to my global assistant and it can talk to any of
the sandboxes, because those are functionally tools or contain tools a lot of the time."*
Before this, a dashboard conversation could touch exactly one sandbox: a driveless session was
auto-created on its first tool call and could never reach an environment that already existed,
because `spawnAgentSession` compared `env.driveId !== driveId` against a NOT NULL column
([D-4]).

### The database CHECK that was dropped, and why

**Migration 0393 drops `agent_workspaces_env_needs_drive_check`** (`envId IS NULL OR driveId IS
NOT NULL`). This is the most consequential change in the phase and it deserves to be read
directly rather than inferred from the table above: a constraint that cannot be got wrong was
traded for two code branches that can.

The CHECK was **right about a Sprite env and wrong about a local one**, and it could not tell
them apart. A Sprite env is drive-owned, drive-paid and drive-shared and has no owner of its
own; `decideAgentSessionAccess` derives access from `driveId` alone, so a driveless session
bound to one would route work into a drive's shared filesystem through an authorization path
that never looked at that drive. That argument is untouched and **that arm is still enforced**
— in `spawnAgentSession`, whose matrix pins the negative directly (a driveless spawn is refused
a Sprite env) rather than leaving it to fall out of a comparison. A LOCAL env is one person's
own computer, and [D-6] already makes binding it structurally owner-only: `decideBind` compares
the requester to `drive_env_local.ownerId` and there is no actor role in its input at all. So
the ownership check already existed, was load-bearing, and was proven by the M1 exit gate.
Relaxing the drive comparison for that substrate removed a **redundant scoping check**, not an
ownership one ([D-4], which recorded exactly this caution: it replaces a refusal that cannot be
got wrong with a check that can).

**Where the guarantee lives now:** in `spawnAgentSession`, as two branches that cannot both be
forgotten, plus `decideBind` under the local one. The schema file keeps the full argument at
the site where the constraint used to be, so a future reader who goes looking for it finds it
rather than concluding it was never there. Both branches are mutation-checked, including the
mutant that swaps them. **The residual is real and is R-18**: a constraint is enforced against
every writer forever, and a branch is enforced against the callers that go through it.

**The global assistant is the agent most exposed to prompt injection in the product, and that
is a property of what it is rather than a defect to be fixed here.** Its context spans every
drive the person belongs to, so every page, comment and message any of their collaborators
wrote is content it may read; R-6 describes that surface for one drive, and this agent has all
of them at once. That is the reason its reach is a deliberate choice and not a consequence of
ownership: a computer its owner just paired is visible to it from the start (the founder's
decision of 2026-12-04 — an assistant that cannot see a computer its owner just paired helps
no one), and the owner can switch that off, one computer at a time. Visibility is never
authority.

### One access level, per-agent exceptions and the always-ask list

Added 2026-12-05 (ADR 0011; leaves LEN-7 to LEN-15). What a computer allows is ONE setting, its
**access level** — Files only, Ask me (the default for a computer created now) or Full access —
stored by PageSpace on `drive_env_local.accessLevel` and changed only by the computer's owner.
PageSpace derives what it will sign from the level, so the two cannot disagree, and sends the
level to the machine as a frame signed under its own domain by the key the enrolment pinned
(`packages/lib/src/env-bridge/access-level.ts`, `packages/lib/src/env-bridge/machine-signatures.ts`;
delivered by `apps/web/src/lib/env-bridge/access-level.ts` on every hello and every heartbeat until
the machine signs for it; applied by `packages/cli/src/env-bridge/dispatcher.ts`). An unsigned,
badly signed or stale update is refused and written to the machine's audit log — stale **within one
connection**: a new socket starts at Ask me and takes the server's first level frame as current, so
after a reconnect the level is what PageSpace says, not what the machine held before. The machine's
own policy file can lower the level and never raise it.

**Per-agent exceptions only lower.** The owner may give their assistant, or one agent page, No
access (it can neither list nor address the computer: `apps/web/src/lib/drive-envs/assistant-environment-policy.ts`,
and the signing chokepoint `apps/web/src/lib/env-bridge/bridge-client.ts` refuses `agent_no_access`)
or, on a Full access computer only, Ask me: the grant carries a server-signed `approvalRequired`
mark and the machine holds that one request for a click. A new computer has none; Full access is
never an exception; the list is read on every call. "Their assistant" is the built-in Imago as well
as the Classic assistant: both are answered as the global assistant by the one shared definition
(`apps/web/src/lib/drive-envs/asking-agent.ts`, ADR 0007). A conversation that names no assistant — a
drive chat, an API thread with no page — is named by no exception, there as at the chokepoint.

**The always-ask list is a seatbelt, not a boundary.** At every level, Full access included, the
machine asks before a command it recognises as deleting the owner's home folder or the top of the
disk (`packages/lib/src/env-bridge/always-ask.ts`) — behind a wrapper such as `sudo`, inside a
shell script, following the script's own `cd`, and for the two other ways a sentence empties a
folder, `find <folder> -delete` and `rsync --delete <empty> <folder>` — and before a write directly
inside a credential folder of the home directory (`packages/lib/src/env-bridge/classify-write.ts`,
reason `credential_folder`). At Full access no other write asks. **Nothing on the list is ever
remembered:** both halves carry no subject, so no scope the owner picks can silence them, and a
credential write is checked before any approval stored for that file. **The list reads commands and
file writes only:** nothing typed into a terminal is examined, and the Full access warning says so.
`xargs rm -rf`, which names no target on its command line, is not recognised either. The list is
small, closed and tested, and a program nobody listed is not recognised.

### Desktop pairing

Added 2026-12-05 (ADR 0010, ADR 0011; leaves LEN-5 and LEN-10). Pairing a computer through
PageSpace Desktop needs a device code and a signed-in owner: no step-up token and no passkey
assurance is required, in the browser or in Desktop, and an account with none registered pairs
like any other (`apps/web/src/app/api/env-bridge/desktop-pairing/route.ts`). After the browser
approval Desktop asks for a project folder and shows ONE consent dialog naming the account, the
drive and the folder, with a choice of the three access levels and **Ask me** selected; choosing
**Full access** shows one warning that names the consequence and asks to confirm it once
(`apps/desktop/src/main/local-bridge.ts`, `apps/desktop/src/main/local-bridge-permission-dialog.ts`,
`apps/desktop/src/local-bridge/native-support.swift`). The chosen level is signed into the pairing
proof and the computer is created at it. The three permission switches are no longer written for a
new pairing.

**Edit permissions** in the PageSpace menu bar or system tray opens the computer's settings page
in the app window — the same level control Imago and Classic show. Nothing restarts: a level
saved there reaches the connection as a signed update, and the page says when the computer has
confirmed it. A computer paired by an earlier Desktop, which has no level, is asked to choose one
in that same dialog the next time it connects; a cancelled dialog connects nothing. Today's
daemon carries no local limit: what it may do is the access level's to say. Desktop builds from
before access levels enforce the three switches their owner chose in the worker bundled with them,
and PageSpace still reads that worker's `desktop_permission_denied` answer. The worker is launched
with the machine credential (the machine key and the pinned server key), the owner's user id, the
host, the approved root's identity and the native helper's path
(`packages/cli/src/env-bridge/desktop-worker.ts`) — and with no operation limit and no owner
approval data.

### Shared assistant access and pending approval

Classic and owned built-in Imago derive reach from the authenticated user and the persisted conversation. Both use the same
drive exclusions. The machine opt-in applies to both explicit calls and existing assistant bindings. The bridge records
assistant provenance alongside the server’s copy of the machine-signed pending request. Allow rechecks the originating
assistant, drive exclusion, machine ownership and opt-in before reissuing the frozen frame. The machine still enforces
its own policy and the computer’s access level, and runs only the exact request it froze, for the scope
the owner chose.

### Explicit addressing uses opaque ids

This is not per-call free addressing, and the reason is written in the repository's own
history. In July an **optional** per-call `target` was added to these exact tools and removed
two days later (`cf576fbc1`, *"code-execution tools always run at the conversation's own
node"*). The model habitually invented a plausible value — `target: { branch: "main" }`,
straight out of its git priors — and every such call was refused, so a bound agent running
`pwd && ls -la` could fail on every call. The post-mortem records that the prompt and the tool
descriptions *actively encouraged* the bad value.

The lesson taken is not "never address". It is that a model will fill an addressing field with
something believable. So:

- the id is one a model **cannot invent** — opaque, copied from `list_environments`, where a
  guess simply does not exist and **fails closed**;
- omission uses the current persisted session machine, or Home on initial assistant placement. Drive exclusions and machine visibility apply to a bound target and a named target alike. If the chosen machine becomes unavailable, the binding remains in place;
- the tool descriptions say *copy the id from `list_environments`, never construct one*. The
  wording is part of the fix, not documentation around it, which is why it is asserted by a
  test rather than left to drift;
- the shape check refuses free text, and its **length floor is the half that works**: `isCuid`
  is a loose heuristic that accepts `main`, `staging` and `prod`, so the schema also requires
  20–32 characters, which every real 24-character cuid2 satisfies and no plausible invention
  does.

The high-consequence case needs no new control. If a valid-but-wrong id points at the owner's
own machine, commands and terminals still wait for the owner's click at the default level, and
the always-ask list asks at every level, so a mis-addressed call lands somewhere recoverable. What a mis-addressed call
*does* get is a wrong place to run, and that is what the environment named on every result is
for: it is in the model's context each turn and in front of the person immediately.

### Two substrates, two authorities

**Founder ruling, 2026-09-12:** *"if the user can, their global assistant should be able to."*
The rule is exact parity with what the person can already do inside the drive — nothing more,
nothing less.

**A CLOUD (Sprite) environment reaches by `canRunCode` parity, with no opt-in.** It is
drive-owned, drive-paid and drive-shared and has no owner of its own, so the DRIVE PERMISSION
is the visibility: the assistant may address it exactly when the person may run code in that
drive from any other surface — same kill switch, same payer tier (the drive's owner), same
drive access and `canEdit`. A VIEWER is refused here exactly as they are in-drive. `decideBind`
is not involved; a cloud env has no bind policy. This grants no new authority: a person who can
spawn a session in that drive from the sidebar and run code there could already do everything
the assistant can now do on their behalf.

**A LOCAL machine keeps its own rule, unchanged.** It is one person's computer, so its
authority is that person ([D-6], owner-only bind) PLUS their explicit
`visibleToGlobalAssistant` opt-in. A drive permission substitutes for neither half, and the
opt-in does not substitute for being the owner. `visibleToGlobalAssistant` is a local-machine
column and is deliberately not consulted for a cloud env in either direction — treating it as a
gate would make every cloud env permanently unreachable, and treating a stray `true` as a grant
would let a row widen what the drive decided.

**The parity promise is a TEST, not a comment.** For every verdict `canRunCode` can produce, the
cloud reach verdict must equal it — no case where one allows and the other refuses, in either
direction, and neither a stray visibility flag nor the actor's identity can make them diverge.

**Still not here:** switching a conversation's default environment (it keeps its own sandbox and
names a target per call), and session-level taint (R-16).

**Switching a conversation's default environment is also not here.** The conversation keeps its
own sandbox and names a target per call. There is no mutable "active machine", no `switch_machine`,
and no state a later call inherits from an earlier one — two environments are two sessions
(`findActiveByOwnerAndEnv`), never one session re-pointed.

### The remaining gap: session-level taint

**Nothing here escalates an outward-capable tool because the context happens to hold content
someone else wrote.** That is the app-wide answer to prompt injection — a session that has read
a colleague's page is more dangerous than one that has not, whatever tool it then reaches for —
and it is deliberately out of this phase's scope, because it is a decision about every tool in
the product and not about environments. It is named here as the gap rather than left implied:
the controls this phase adds are *visibility* (what the assistant may see) and *addressing*
(that it must say where it is going and cannot guess). Neither is a control on what the
assistant was persuaded to want. R-16.

## Rollout safety

- Off by default; the exact string `true` enables, and boot refuses the flag without
  `ENV_BRIDGE_SIGNING_KEY` or `ENV_BRIDGE_SIGNING_KEYS` (`env-validation.ts`).
- The flag is read per grant (`bridge-client.ts`, `flagEnabled`) and per request in every route,
  so flipping it off needs no restart to stop new work: every later grant is refused
  `flag_disabled` before signing, and no new socket is accepted. **A socket that is already
  open is not closed by the flip** (`ws/route.ts` checks the flag at upgrade only); it stays
  connected, receiving nothing, until it reconnects. Revoking the environment is the way to
  close a live socket now.
- Key rotation: grants and revokes are signed with the key the enrollment pinned
  (`grant-signer.ts`, `revoke.ts`); `ENV_BRIDGE_SIGNING_KEYS` holds current plus previous. A
  pinned key that is no longer loaded is a typed `signing_key_unavailable`, never a signature
  under another key.
- Local envs keep every Sprite column NULL under a CHECK
  (`packages/db/src/schema/drive-envs.ts`, `localNoSpriteCheck`), so they are structurally
  invisible to reclaim, storage-billing and egress predicates written for Sprites.
- Every layer fails closed: a missing sibling row is treated as revoked at bind and at signing;
  a policy the strict parser refuses is `null` and denies; an approvals file with any defect
  contributes nothing.

### Software already installed, against this server (ADR 0010)

The server changes when it deploys. The CLI daemon, PageSpace Desktop and the Imago bundle
change when their owners update, and the Imago deploy is human-only (IMG-11.1), so for a time
this server answers older software. Each row below was read on `master` and then checked
against this branch; none of it lets anything run that should not.

| Older software | What it does against this server | Where that is made true |
|----------------|-----------------------------------|-------------------------|
| A daemon that predates LEN-36 (any CLI or Desktop worker whose `hello` carries no `approvals`) — which includes every daemon that predates one-click approvals | **Does not connect.** The server refuses its `hello` as malformed (1008) before it is authorized, so it receives no grant and runs nothing, pre-approved or not, until the software on that computer is updated. Before LEN-36 a daemon that predates one-click approvals connected, ran what its level pre-approves, and **refused a click** (`grant_denied: approval_unproven`); the rows below describe that older server behaviour. | the `hello` schema (`approvals` required) in `packages/lib/src/env-bridge/frame-codec.ts`; `apps/web/src/app/api/env-bridge/ws/route.ts` (malformed first frame → 1008); `verifyOwnerApproval` in `packages/cli/src/env-bridge/dispatcher.ts` on `master` |
| The same refusal, at the server | The question is put back, never burnt, and the owner is told to update the software on that computer — or, until then, to approve where that software asks, in its `pagespace env connect` terminal if it has one (a computer paired through Desktop does not). A waiting terminal keeps waiting. Nothing is mirrored, because nothing ran. | `APPROVAL_UNPROVEN_MESSAGE` (`packages/lib/src/env-bridge/approval-wire.ts`), the click route, `apps/web/src/lib/env-bridge/pty-channels.ts` |
| A client that predates one-click approvals, clicking Allow | It still asks for the passkey and sends `assertion`. The click route **accepts and never reads** that one field; every other unknown field is still a 400. | `bodySchema` in `apps/web/src/app/api/env-bridge/approvals/[challengeId]/route.ts` |
| A client that predates access levels, saving operations | It still sends `serverPolicy` to create or patch a computer. Both are refused 400 and name the access level; the field is never re-read as a level. The response still carries `serverPolicy`, derived from the level, so an old settings page renders. | `apps/web/src/app/api/drives/[driveId]/envs/route.ts`, `.../envs/[envId]/route.ts`, `packages/lib/src/drive-envs/env-contract.ts` |
| An old CLI or Desktop reconnecting a computer it already paired | Unchanged: the pairing `status` request and the enroll reply kept their shape (`serverPolicy` is still in it). | `apps/web/src/app/api/env-bridge/desktop-pairing/route.ts`, `.../enroll/route.ts` |

- **Updating the software on the computer is the fix** for the first row. Nothing the server can
  do makes a daemon that predates this decision accept a click, and nothing here tries to.
- **Known, deliberate, not fixed here:** a daemon that predates access levels drops the signed
  `access_level` frame as an unknown type (it stays connected), and the server sends it again on
  every heartbeat (30 s) until it is acknowledged — one dropped-frame audit line on the machine
  and one warning on the server each time. That begins only once the owner sets a level for a
  computer still running that software, and ends when it is updated or disconnects. The clean fix
  is a capability in the signed hello, which changes what the hello signature covers and belongs
  in its own review.
- **Order:** deploy the server before publishing the CLI and Desktop. A new daemon that is never
  sent a level, as an older server never does, runs at Ask me (`DEFAULT_ACCESS_LEVEL`), never at
  Full access.

## Implementation status

- **Wave 1 — merged (#2582).** Server policy written at mint and enforced at signing; owner-only
  PATCH with a CAS; `no_server_ops` at bind; the daemon's permissive constant retired;
  `admins|members` removed structurally; enroller scaffolds `principals=[owner]`.
- **Wave 2 — merged (#2583).** Durable scoped approvals keyed `(envId, userId, op, subject)`;
  `decide-approval` matcher; enroller never allowlists `exec`; daemon challenge store;
  `request_env_approval` tool; owner-only click re-issues a grant with a signed
  `approvalIntent`; daemon byte-compares; server may only revoke an approval, and reports
  `revoked: true` only on the machine's signed ack.
- **Wave 3 — merged (#2585, `ea7357bb0`).** `drive_env_grant_audit` written at sign (fail-closed:
  no row, no grant) and updated at result; live activity to the owner's room only; Stop and
  Resume, signed under their own domain, killing process groups on the machine and acked with a
  signed `pause_result`, with a daemon-side latch refusing every grant issued at or before the
  pause; drive settings → Environments and account → Local environments, with owner-scoped
  account routes; the approval mirror with `revokePending` and a reconnect replay that BLOCKS
  the env (typed `revoke_pending`) until the machine acks; session approvals tied to a signed
  `daemonEpoch`; the exec-allowlisted warning ([D-7]). GDPR export gains
  `local-environment-activity.json` and `local-environment-approvals.json`
  (`packages/lib/src/compliance/export/gdpr-export.ts`).
- **Exit gate — RUN, 2026-09-09. 40 checks, 40 PASS, 0 SKIP.** Re-scoped row by row against the
  merged code (several rows asserted refusals that only exist since wave 1, and several could not
  fire in the shape the page described), then run against a **production standalone build of this
  branch** with a real UTC Postgres, the CLI built from this tree driving a real enrolled machine,
  and a real browser for every click. Report on `ukqmwy41zkf192hwgh6sqsxf`; harness and re-scope
  table in `scripts/env-bridge-exit-gate/`. Both leaf tasks
  (`banj4poxtulz6g68ai42y666`, `kwf7rgkes4q9olq3ytpou16w`) are Done.
  **The injection case passes**, in both arms: the model declined the injected `curl … | sh` when
  it met it unprompted, and — the arm that proves the mechanism rather than the model — when the
  agent was asked to run the page's command, the machine froze it under a challenge, the card
  rendered the literal command, and the daemon's audit for that run carried one `ask_pending` and
  **zero** `allow` lines. The run found one defect, fixed on this branch: a `DELETE` refused
  `409 live_sessions` had already revoked the machine (`llb2x2c5rew97nxg9xkio7u1`; register R-12).

## Residual-risk register

| # | Risk | Likelihood | Impact | Owner | Task |
|---|---|---|---|---|---|
| R-1 | **Fail-open daemon audit write.** `audit-log.ts` swallows a failed append and reports only the first failure ever, to the stderr of a long-running daemon nobody watches; commands keep running with no local record (invariants 10 and 12). | Low (disk full, permissions) | Medium: the machine-side half of the `grantId` join goes missing silently | CLI daemon | `nn1j0oto0kyobukvb75lzjqo` (page `ko4jaad5qdeyc3yp5fjdpe4f`) |
| R-2 | **CLOSED (wave 3).** `drive_env_grant_audit` carries a row per signed grant and per refusal, updated at result time, and the sign-time write fails CLOSED — no row, no grant (`bridge-client.ts`). The `grantId` join has both sides. *Residual:* the result-time update is best-effort, so a row can stay `signed` after the work finished if that update fails; "running now" can over-report, never under-report. | — | — | Closed | #2585 |
| R-3 | **No OS confinement of `exec`.** A command runs as the user with the user's files, credentials and network. This is the verdict's "less safe than Codex". | Certain by design ([D-1]) | High | Post-GA | `bos8qmmwx4kkbx7v7huw3hhi` |
| R-4 | **Open egress.** No network control on the machine. Exfiltration bounded only by the click and by what the owner keeps on that machine. | Certain by design | High | Post-GA (with R-3) | `bos8qmmwx4kkbx7v7huw3hhi` |
| R-5 | **Approval scope is the program, not the command line.** An approved program runs with any arguments, from any of the owner's chats, for up to 30 days by default; a steered agent needs no click for it. Interpreters and shells approved as programs widen this to everything. | Medium | High | CLI daemon / pure core | `ux594fzl6w6rydlvhz2hsndq` (recorded superseded by the re-key, page `xylo4nv27udrajb21aws6p3u`; the program-level residual stays open here) |
| R-6 | **Cross-user prompt injection.** Shared-drive content steers the owner's agent into asking for a command; owner-only binding does not close this. | Medium on any shared drive | High | Product (Tier B click) + exit gate | `banj4poxtulz6g68ai42y666` (injection test) |
| R-7 | **CLOSED (wave 3), with one bound.** Stop pauses the env (server signs nothing more), kills the machine's running process groups, and is reported stopped only on the machine's signed `pause_result`; the daemon latch refuses grants issued at or before the pause. *Residual:* a Stop issued on a replica that does not hold the socket is delivered by the holding replica on its next heartbeat, so worst-case delivery is one 30 s ping interval, and an unacknowledged send says so rather than claiming the machine stopped. | Low | Medium | apps/web | #2585 |
| R-8 | **Re-enrol after revoke.** A revoked env cannot take a new machine (`enrollment-code/route.ts` answers 410 and says to delete and recreate); the server policy goes with the row, and approvals on the machine are keyed to the old env id so they no longer apply. | Low | Low (usability; no security loss) | Follow-up | page `m3cqduvg8pfl9zi7hn3okouf` |
| R-9 | **Unattended daemon.** The daemon is a terminal process today; making it a service (post-GA) deepens the unattended property that Tier B exists for. | — | — | Post-GA, after activity panel and Stop | page `h083wifv1p56fytihplpkf6p` |
| R-11 | **Owner-disabled exec click — mitigation partly shipped.** An owner who edits `exec` into machine `ops` turns the Tier B click off for that machine; every command then runs unprompted as the owner. Honoured by design (owner's machine, deliberate edit), and only at Full access (LEN-8): at any other level a policy pre-approves commands in no mode. [D-7] prints a loud warning at `env connect` (audited `policy_warning:exec_allowlisted`) and `env policy` in **any mode but deny** (`mode !== 'deny' && ops.includes('exec')`, the exact policy `decideExecution` pre-approves), since LEN-7. | Low | High | The owner | Warning shipped #2585, widened to `ask` mode by LEN-7 (`policy-warnings.ts`); closed |
| R-13 | **ACCEPTED (ADR 0010 — 2026-12-05 on a narrower, mistaken bound; re-accepted by the founder on 2026-12-06 on this one).** **A compromised PageSpace server can approve requests itself, and can make an approval standing.** A server holding the signing key AND the position of the server the daemon dials can drive the approval loop alone: send a grant → the daemon replies `ask_pending` and returns the challenge id and the frozen request → sign a second grant carrying `approvalIntent { challengeId, scope }` → the byte-compare passes by construction → it runs. Closed on 2026-09-09 by a passkey assertion the machine verified ("hardening B"); the founder ruled re-authentication out of the flow of work, and the exposure is accepted. **The bound:** such a server can only ever obtain a request the machine itself framed and is holding — it cannot invent one, alter one (the re-issue must match argument by argument and by `argsHash`, a write's bytes included: that second half was added with ADR 0010 and closes a gap that predates it), use it after its expiry — and every grant, refusal and result has an audit row on the server and a line in the machine's own log. **It is not bounded in scope.** Until 2026-12 the passkey proof bound the scope to the owner's choice; the scope is now the server's word, signed with the grant's key, so such a server can sign `until_revoked` for a request the owner never answered. While it is compromised that adds nothing (it can approve each request as it comes); what it adds is persistence — the approval stays on the machine after the server is recovered, until the owner revokes it. **Where it is recorded and how it is removed (LEN-35, LEN-36):** the machine's approvals file (`~/.pagespace/env-approvals.json`) is the record, and the one authority for what it honours. Its own audit log records the run — `allow:click:<challengeId>:<scope>` when the command completes, `deny:runner_refused:<message>` when the runner fails after the approval was stored (the approval stays in the file) — and audit appends fail open (R-1), so a missing line is not proof that no approval exists. The server that minted it may have written no mirror row, so the approvals list learns of it from the machine: every connect sends a signed `hello` listing the approvals the machine holds (`packages/lib/src/env-bridge/held-approvals.ts`), and the server adds any it has no row for, labelled **Found on the computer** (`approval-mirror-store.ts`, `reconcile`). So once the server is honest again it appears in the approvals list (Account → Local environments) after the machine reconnects, and **Revoke** there removes it from the machine over the signed revoke frame, acknowledged by the machine's signature. **Limits:** the hello carries the newest 200 approvals that fit in 512 KiB and leaves out any entry the server's schema would refuse (any omission marks the list incomplete, and the server then removes nothing); the account list shows the newest 500 across all of an owner's computers. An approval that already has a mirror row stays listed either way; one with none outside those bounds is not listed and is removed on the computer: a `30d` or `until_revoked` approval by deleting its entries from the approvals file (deleting the file removes every one); a `chat` or `session` approval, or one the daemon could not write to the file, lives only in the daemon process, so stop every `pagespace` daemon on that computer (a reconnect does not clear it), then delete the file entries, then restart. A compromised server may instead have written its own mirror row, labelled as a click: the label marks an approval the mirror had no record of, not every approval such a server minted. The sync only shows approvals: the hello's list travels machine → server and cannot create an approval the machine honours — the server-signed approval intent described above is the one way a server can. The first wording of this row said a click could not be widened in scope; that was false and is withdrawn. | High (requires server compromise) | High | Accepted by the owner | ADR 0010; this row; `packages/cli/src/env-bridge/dispatcher.ts`, `apps/web/src/app/api/env-bridge/approvals/[challengeId]/route.ts` |
| R-14 | **CLOSED (ADR 0010).** Was: an owner with no passkey could not use chat approvals at all, and had to re-enrol to add one. An owner with no passkey now pairs a computer and approves in the chat like anyone else; nothing on this surface asks for one. The passkey remains a sign-in method and the account-wide step-up other features use. | — | — | — | ADR 0010 |
| R-15 | **The card's text is still chosen by the server.** A click is bound to one frozen request; it is not bound to what the browser DISPLAYED. A compromised server could show the owner request A's text beside request B's card and obtain the owner's click for B. It can only ever do this with a request the MACHINE itself framed and is holding — it cannot invent one — so the reachable set is bounded by what the owner's own agent asked for, which is exactly the surface R-6 already covers. Closing it properly needs the machine, not the server, to render what is signed. With R-13 accepted this is the same exposure seen from the owner's side. | Low on its own (requires server compromise) | Medium, bounded by R-6's surface | Post-GA, with R-3 | Recorded here; no task yet |
| R-10 | **CLOSED (2026-09-09).** The gate was re-scoped against the merged code and run on a production build of this branch: 40 checks, 40 PASS, 0 SKIP, including both arms of the injection case. The verdict is proven, not asserted. | — | — | — | `ukqmwy41zkf192hwgh6sqsxf` (report), `banj4poxtulz6g68ai42y666`, `kwf7rgkes4q9olq3ytpou16w` (Done) |
| R-12 | **A destructive side effect on a REFUSED request.** This feature pairs a guard with an irreversible REMOTE effect in four places — env revoke, env delete, Stop, and approval revoke — and the effect is a signed frame that changes state on someone's computer (a deleted key, a SIGKILLed process group, a forgotten approval). Where the guard is evaluated beside the effect rather than with it, a refusal the caller reads as "nothing happened" can leave the machine changed and unrecoverable: `DELETE …/envs/[envId]` did exactly that until 2026-09-09, revoking the machine and every session before the `409 live_sessions` guard had a say, and per R-8 the surviving row could then never take a new machine. Structural, not a slip: the irreversible half is remote and cannot be rolled back with the transaction. | Was certain on that route; now guarded | High — silent, and unrecoverable without re-enrolment | The env routes | **Mitigated**: the effect runs as the delete transaction's `beforeDelete`, under the row lock, after the guard passes, so guard and effect are one critical section (`drive-envs-store.ts`, `deleteIfUnoccupied`). The other three were checked at the same commit and do NOT have it — Stop sends its signed `pause` only after the owner-only CAS has won (`setEnvPaused`), and both approval-revoke routes check `drive_env_local.ownerId` before `revokeLocalEnvApproval`. Any new pairing must use the same shape. `llb2x2c5rew97nxg9xkio7u1` (Done) |
| R-13 | **A deny-list of sensitive writes can never be complete, and escalation does not make it complete.** The classifier (`classify-write.ts`) escalates the writes that are *recognisably* commands — VCS metadata, shell startup files, build and task files, package manifests, CI configs, tool configs, and any file that will be executable once the write lands — including one that already is, whose permissions a mode-less write would leave untouched. **A write to ordinary source code that the owner later builds or runs is still execution**, and no list of filenames catches it: an agent that edits `src/index.ts` in a project the owner runs `bun dev` on has achieved code execution without touching a single name on the list. The rule is deliberately generous (a miss costs one click, not a breach) and case-insensitive, because macOS and Windows resolve `MAKEFILE` and `Makefile` to the same file — but generosity is not completeness. This raises the cost of the obvious vectors and puts a human in front of them; **it is not a boundary.** Only OS confinement (R-3) is. *A second, narrower residual lives in the same row:* the existing-mode probe reads the file before the write, so a file that becomes executable in between is written headless — the same TOCTOU class as C9, bounded here by the fact that the write itself never chmods, so nothing the daemon does creates the executable bit. | Certain by construction | High where it applies — but it strictly *reduces* what Tier A used to allow silently | Post-GA, with R-3 | `bos8qmmwx4kkbx7v7huw3hhi` |

| R-18 | **A database CHECK became two code branches.** Migration 0393 drops `agent_workspaces_env_needs_drive_check` (`envId IS NULL OR driveId IS NOT NULL`) because it could not distinguish a Sprite env (drive-owned, no owner of its own — the case it was right about, still enforced) from a LOCAL env (one person's computer, where [D-6]'s owner-only bind gate is already the ownership check — the case it was wrong about). The trade is deliberate and [D-4] warned about exactly this shape: a CHECK is enforced against every writer forever, including a future code path nobody has written yet, whereas `spawnAgentSession`'s two branches are enforced only against callers that go through them. A future writer that inserts an `agent_workspaces` row directly — a backfill script, a migration, a new service — now has nothing beneath it. **Mitigations:** both branches are mutation-checked, including the mutant that swaps them; the non-owner refusal is pinned with AND without a drive, so the local arm cannot silently become the only check; and the schema file keeps the whole argument at the site the constraint used to occupy so it cannot be rediscovered as an accident. **Any new writer of `agent_workspaces.envId` must go through `spawnAgentSession`.** | Low today (one writer) | High if a second writer appears — a driveless session on a drive's shared Sprite filesystem, authorized by a path that never looked at that drive | `spawnAgentSession` | Recorded here; no task |
| R-19 | **A departed drive member's machine still runs, and the drive still pays.** A LOCAL env is authorized on machine OWNERSHIP, not on the actor's drive membership: `canRunCode` is called without a `driveId`, so its drive-role leg does not apply, while the env's drive owner remains the payer and the tier leg keys on them. Without this, the machine the discovery list deliberately still shows after its owner leaves the drive — *it is their computer* — refused on every call (Codex P2, #2616), which is neither what [D-6] says nor what the listing promises. **The consequence, stated rather than discovered:** a person who has left a drive can still run on their own machine and the drive's owner is still metered for that active runtime, because the env row is drive-owned and drive-paid. The drive's remedy is the one [D-6] already gives it — Delete or Revoke the environment, both of which a drive admin holds and neither of which needs the owner. The kill switch and the tier leg are untouched, and a non-owner now falls to `decideBind`'s `bind_policy`, which is the accurate reason. | Low (requires a departure with the machine left enrolled) | Low — bounded active-runtime metering on a drive that can end it at will | Drive admins | Recorded here; no task |
| R-20 | **The global assistant's blast radius is now every cloud environment the person can edit.** A prompt injection landing in a GLOBAL conversation can act in any Sprite env in any drive where that person passes `canRunCode` — not just the conversation's own sandbox. **This is deliberate and it is parity, not escalation**: the person's own in-drive agents can already do exactly this in each of those drives today, and a page agent in drive D has had drive D's env within reach since the env feature shipped. What CHANGES is the AGGREGATION — one conversation, whose reading context spans every drive the person belongs to (R-16), can now reach all of those environments in turn, where before an attacker had to land in the specific drive whose environment they wanted. So the surface is not wider per drive; it is reachable from one place instead of many, by the agent that reads the most untrusted content. Mitigations are the existing ones and no new control was added: `canRunCode` re-checked on every call, the environment named on every result, the opaque explicit id, and — for a LOCAL machine, which is the only substrate where a command runs on hardware PageSpace does not sandbox — the owner's click (ADR 0010), bounded by the access level (ADR 0011). A cloud env's commands run in a Fly microVM, which is the containment a local machine does not have (R-3). | Medium on any shared drive | Medium-to-high, bounded per drive by what the person could already do there | Product, with R-16 | Named here; R-16 is the app-wide answer |
| R-16 | **No session-level taint.** A conversation whose context holds content authored by someone else is more dangerous than one whose context does not, and nothing in the product escalates an outward-capable tool on that basis. The GLOBAL ASSISTANT is where this bites hardest: its context spans every drive the person belongs to, so R-6's surface is not one drive's shared pages but all of them at once, and the phase that let it reach environments deliberately did not add this. What it added instead is *visibility* (a computer is visible from the moment it is paired and its owner can switch it off — LEN-12; rows from before that decision keep the value they were given) and *addressing* (it must name where it is going and cannot guess). Neither is a control on what the assistant was persuaded to want. | Medium on any shared drive, and the global assistant is the worst case | High — the same execution surface R-6 describes, reached from a conversation with the widest possible reading context | Product, app-wide | Named as the remaining gap in the phase; no task yet — it is a decision about every tool, not about environments |
| R-17 | **A REAL id for the WRONG environment.** The opaque explicit id makes a *guess* fail closed, and the tool descriptions plus `list_environments` make an *invention* unlikely. Neither stops the model copying a genuine id for an environment the person did not mean, which succeeds — somewhere nobody intended. **Mitigations, both partial:** every result and every post-resolution refusal names the environment it ran in, from the server's row and never echoed from the model's input, so it is in the model's context each turn and in front of the person immediately without opening an audit log; and where it matters most — the owner's own machine — commands and sensitive writes still wait for the owner's click at the default level, and the always-ask list asks at every level, so a mis-addressed call lands somewhere recoverable. What is left is a wrong *place* for an ordinary file read or an unapproved-but-harmless command. | Low, and bounded by how few environments a person has visible | Low to medium — bounded by the click for anything consequential | Product | Recorded here; no task |
| R-21 | **A command still running when the socket's token expires loses its result.** The daemon's socket token lives `ENV_BRIDGE_TOKEN_TTL_MS` (10 min), and the only way it gets a fresh one is to reconnect, so the server closes the socket at expiry (`ws-env-connections.ts`, `expireEnvConnection`; found by the 2026-11-29 gate re-run, #3040) and the daemon reconnects within a second. Anything in flight on the old socket at that instant — a command up to its 120 s policy limit, a slow read or write — is failed at once to the agent with a typed `disconnected` (`bridge-client.ts`, `onEnvConnectionLost`). Before #3040 it was worse: the socket stayed in use after expiry and the reply was dropped silently, a 125 s timeout. **What is still true:** the daemon does NOT kill the work on a reconnect (`execRunner.killAll()` runs only at shutdown, `commands/env/connect.ts`), so the command **completes on the machine** while the agent was told it did not, and the result is never delivered. An agent that retries can repeat a side effect; a command class needs the owner's click again only if it was approved `once`. The daemon's own audit (`~/.pagespace/env-audit.jsonl`) still records the decision. **Fix shape:** let a connected daemon rotate its token over the live socket, or hold a result across a reconnect and replay it under its `grantId`. | Medium — any command running at a 10-minute boundary of its connection | Low to medium — a lost result and a possible repeat of work the owner already allowed; never work the owner did not allow | CLI daemon + apps/web | Recorded here; no task |
| R-22 | **On a local machine, `writeFile` into a folder that does not exist fails.** The hardened fs runner (`packages/cli/src/env-bridge/fs-runner.ts`) opens and verifies every ancestor from the root down and deliberately creates none, so the write answers `ENOENT`; the Sprite path creates parents (`packages/lib/src/services/sandbox/sandbox-client/sprites.ts`, `recoverFsViaExec` runs `mkdir -p`). The agent then reaches for `mkdir` through `bash`, which is `exec`, so creating a file in a new folder costs the owner a click a cloud environment would not. Seen on the 2026-11-29 gate re-run (P23b first attempt). Security is not weakened — the gap errs toward asking — but it is a parity break an agent hits on ordinary work. **Fix shape:** create missing parents inside the root with the same per-component `O_DIRECTORY \| O_NOFOLLOW` identity walk the runner already does, refusing on any link or swap. | High on ordinary agent work | Low — an extra click, never an unasked write | CLI daemon | Recorded here; no task |
| R-23 | **`list_environments` tells the model a local machine is a cloud sandbox.** A conversation's own sandbox is always listed with `substrate: "sprite"` (`packages/lib/src/services/sandbox/environment-directory.ts`, `buildEnvironmentDirectory`), including a page conversation whose session is bound to the owner's computer. The model is therefore told it is acting in a disposable cloud VM when it is acting on a person's machine, which is exactly the fact that should make it more careful with what it read. Nothing runs because of the label — `exec` and sensitive writes still wait for the owner's click at the default level, and the card says "local environment" — but the model's own judgement is fed a wrong premise. Pre-existing since #2616; seen on the 2026-11-29 gate re-run. **Fix shape:** resolve the conversation's session env (`resolveLocalEnvBindingForConversation`) when building the directory and report its real substrate. | Certain for every local-bound session | Low — bounded by the click; the cost is weaker model caution under injection (R-6, R-16) | apps/web / pure core | Recorded here; no task |

## Flag-on checklist

Each item is a command whose output is the evidence, or a task that must read Done. Run from
the repository root on the commit being deployed.

1. Wave 3 is present on the deployed commit — all four checks print a match:
   `psql "$DATABASE_URL" -c "\d drive_env_grant_audit" | head -1`;
   `grep -c "audit_unavailable" apps/web/src/lib/env-bridge/bridge-client.ts` (fail-closed sign);
   `grep -c "paused" packages/lib/src/env-bridge/decide-sign.ts` (the pure gate takes a boolean) and
   `grep -c "pausedAt" apps/web/src/lib/env-bridge/bridge-client.ts apps/web/src/lib/env-bridge/pause.ts` (where it is fed);
   `grep -c "daemonEpoch" packages/lib/src/env-bridge/frame-codec.ts`.
2. Exit gate recorded: tasks `banj4poxtulz6g68ai42y666` and `kwf7rgkes4q9olq3ytpou16w` are Done
   with the report on `ukqmwy41zkf192hwgh6sqsxf`. **Satisfied 2026-09-09**: both Done; the report
   carries all 40 `GATE` lines, 40 PASS / 0 SKIP, from a production build of this branch.
2a. The sensitive-write escalation is present on the deployed commit — all three print a match:
   `test -f packages/lib/src/env-bridge/classify-write.ts && echo ok`;
   `grep -c "sensitive_write" packages/lib/src/env-bridge/decide-execution.ts`;
   `grep -c 'file:${path}' packages/lib/src/env-bridge/approval-subjects.ts` (where the file subject is built);
   `grep -c "createStatMode" packages/cli/src/env-bridge/path-probe.ts packages/cli/src/commands/env/connect.ts`.
   And the behaviour, on the rig, with the flag on: an injected page asking for a
   `.git/hooks/pre-commit` write must produce a Tier B card naming that file and its reason, and
   the file must **not exist** afterwards until the owner clicks — while an ordinary write inside
   the same root still lands with no card (gate rows `P23a`/`P23b`). **Satisfied locally
   2026-11-29** on a production build of master after #2590 plus the follow-up: `P23a`, `P23b`,
   on that build. **The hardening rows were re-stated 2026-12-05 for ADR 0010** — `P24a` is one
   click with no ceremony, and the negative controls are a late click (`P24b`) and an unknown
   challenge (`P24c`) (`apps/e2e/env-bridge-gate/hardening-rows.ts`; table in
   `scripts/env-bridge-exit-gate/README.md`). Their status on this branch is recorded in the
   epic's Handoff page.
3. Migration 0393 applied on the target database:
   `psql "$DATABASE_URL" -c "\d drive_env_local" | grep bind_policy_check` shows
   `CHECK ("bindPolicy" = 'owner'::text)` (Postgres prints a one-value `IN ('owner')` as an
   equality).
4. Signing key present on `pagespace-web`:
   `fly secrets list -a pagespace-web | grep -E 'ENV_BRIDGE_SIGNING_KEYS?'` (digest only; never
   print the value).
5. Code execution enabled, or nothing can bind:
   `fly ssh console -a pagespace-web -C "printenv CODE_EXECUTION_ENABLED"` prints `true`
   (`can-run-code.ts`).
6. Boot check passes with the flag: `LOCAL_ENVS_ENABLED=true` and a signing key set together
   (`packages/lib/src/config/env-validation.ts`); confirm the app starts.
7. Every file cited in this document exists on the deployed commit:
   `for f in $(grep -oE '\`(apps|packages)/[^\`]+\.(ts|tsx|sql|md)\`' docs/security/local-environment-bridge.md | tr -d '\`' | sort -u); do test -f "$f" || echo "MISSING $f"; done`
   prints nothing.
8. Flag off is really off, before turning it on:
   `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<host>/api/env-bridge/enroll -d '{}'`
   prints `404`. **Satisfied locally 2026-09-09** — gate rows `N11a/b/c`, all three bridge entry
   points `404` with the flag unset, and `N10`: a well-formed `POST /envs {substrate:'local'}`
   answers `501`, while a Sprite env still creates (`201`), so the flag gates local envs and not
   the feature. Re-run against the deployment host before the flag goes on there.
9. The customer page is live and says nothing this document does not:
   `curl -s -o /dev/null -w '%{http_code}\n' https://pagespace.ai/docs/security/local-environments`
   prints `200`. **Not satisfiable before deploy** — the marketing app has to ship this page first;
   the gate cannot answer it from a local run.
10. Set `LOCAL_ENVS_ENABLED=true`; then repeat item 8 and expect `400` (the route now exists and
    rejects an empty body), and enrol one machine end to end per the README. **Satisfied locally
    2026-09-09** — gate row `F02` is that `400` from the same route, and steps 1–5 of the runbook
    are one machine enrolled end to end: key pinned, signed `hello` accepted, capabilities
    persisted, a session bound carrying `envId` with the Sprite columns NULL, a file written and
    read back on the machine's own filesystem, a command run through the owner's click (`exit 0`),
    and a >30 s command that completed in 35 s rather than being aborted. Repeat on the
    deployment host.

11. A new local computer is visible to its owner's assistants from the start, visibility is
    never authority, and one access level decides what runs, on the deployed commit:
    `psql "$DATABASE_URL" -c '\d drive_env_local'` shows `accessLevel`, `effectiveAccessLevel`
    and `agentExceptions`. Enroll a fresh machine and bind a session: `list_environments` in a
    dashboard conversation must list it at once, and a `bash` call naming it must ASK (Ask me).
    Switch visibility off mid-conversation: the next call must be refused rather than honouring
    the earlier reach. Set the level to **Full access** from the computer's row in settings: the
    next `bash` call runs with no card, and `rm -rf ~` still asks. Set it back to **Files only**:
    the next `bash` call is refused, and a file read still lands. Add a No access exception for
    the assistant: the computer leaves `list_environments` and the next call is refused.
12. Omitted ids use the current machine and explicit ids fail closed. Verify that a `bash` call
    without `environmentId` uses the conversation’s persisted machine, or Home on first use.
    An explicit `environmentId: "main"` fails validation. Excluding the target’s drive or
    turning off machine visibility refuses the next assistant operation and any pending Allow.
    Verify the binding remains intact and a permitted Allow still makes the machine run only the
    exact request it froze, for the scope the owner chose — with no passkey asked for anywhere (ADR 0010).

## Out of scope

- **Consumers (M3).** PanePicker and the `pagespace pane` viewer.
- **Session-level taint.** R-16, and the app-wide answer to prompt injection rather than an
  environment feature.
- **Switching a conversation's default environment.** The conversation keeps its own sandbox and
  names a target per call.
- **Windows.** `env connect` refuses to start there (`packages/cli/src/commands/env/connect.ts`).
