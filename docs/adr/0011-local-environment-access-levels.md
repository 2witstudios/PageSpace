# ADR 0011 — One access level per computer, lowered by per-agent exceptions and a seatbelt

- **Status:** Accepted.
- **Date:** 2026-12-05
- **Deciders:** Jono (owner), 2026-12-04: one access level per computer chosen at pairing and changed later with one setting; the level is configurable per agent, with an opt-out that exists but is not the default; an exception can only lower what the computer allows; a small always-ask list at Full access.
- **Related:** ADR 0010 (pairing and approvals are trusted on the signed-in session), the threat model `docs/security/local-environment-bridge.md`, `packages/lib/src/env-bridge/access-level.ts` (the words and the rule), `always-ask.ts` (the seatbelt), `agent-exceptions.ts`.
- **Plan:** `Plans/Local Environments — simple setup and approvals` (`bksgem94jpezcme1snokuhz2`), leaves LEN-7 to LEN-15.

## Question

What a computer allowed was set in four places: three switches in the Desktop
consent, a sequence of dialogs behind "Edit permissions", the "Operations
PageSpace may request" checkboxes in settings, and the machine's own policy file.
They disagreed with each other, a computer paired through Desktop could never run
a command without asking however its owner set the switches, and a new computer
was invisible to the owner's assistant until they found another toggle. What
should the model be?

## Decision

1. **One access level per computer.** Every local computer carries exactly one of
   three levels, and the same three words are used on every surface:
   - **Files only** — read and write files in the folder. Commands and terminals
     are not allowed.
   - **Ask me** — the default. Files run; every command and terminal waits for one
     click per new program.
   - **Full access** — commands and terminals run without asking, except for the
     always-ask list (decision 4).

   A computer created after this decision starts at **Ask me**.
2. **PageSpace stores the level and sends it to the computer.** The level is the
   owner's setting on `drive_env_local.accessLevel`. PageSpace derives its own list
   of what it will sign from the level (file operations only for Files only; also
   commands and terminals otherwise), so the two cannot disagree. On every connect
   and on every change PageSpace sends the level to the machine as a frame signed
   under its own domain by the key the enrolment pinned. The machine verifies it,
   applies it before the next request, and answers with a signed acknowledgement
   naming the level it effectively applies. An unsigned, badly signed or stale
   update is refused and written to the machine's audit log (stale within one
   connection: a new connection takes the first level PageSpace sends as sent). The machine's own
   policy file can **lower** the level and never raise it.
3. **Per-agent exceptions, and they only lower.** The owner may give one assistant
   — their own, or one agent page — an exception on one computer:
   - **No access**: that assistant can neither list nor address the computer.
   - **Ask me**: on a Full access computer only, that assistant's commands and
     terminals wait for a click. PageSpace marks the request; the mark is under the
     server signature the machine already checks; the machine skips its
     pre-approved shortcut for that one request.

   A new computer has none. Full access is never an exception. Ask me is offered
   only while the computer is at Full access. Exceptions are read on every call,
   so removing one takes effect on the next request without a restart.
   - *Who "their own" assistant is (added 2026-12-06, from the alignment
     review).* The owner's assistant is the global exception, and it names
     both assistants that stand in the global one: the Classic assistant and
     the built-in Imago. Imago runs as a page conversation (ADR 0007), and read
     as an ordinary page agent it was never reached by "Your assistant" — an
     owner who cut their assistant off had cut off only the Classic one. It is
     now answered as the global assistant wherever an exception is decided,
     in the reach policy and at the signing chokepoint, from one shared
     definition (`apps/web/src/lib/drive-envs/asking-agent.ts`). Anyone else's
     Imago page, and every other agent page, is a page.
4. **A short always-ask list, as a seatbelt.** At every level, Full access
   included, the machine asks before:
   - a command it recognises as deleting the owner's home folder or the top of the
     disk (`rm -rf ~`, `rm -rf /`, also behind a wrapper such as `sudo`, inside a
     shell script, and the Windows equivalents — the shells whose script is
     read are `SEATBELT_SHELLS`, `POWERSHELL_SHELLS` and `CMD_SHELLS` in
     `decide-approval.ts`: `sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `pwsh`,
     `powershell` and `cmd`. The approval reader treats every name in
     `NESTED_SHELLS` (those, plus `UNREAD_SHELLS` such as `tcsh` and `nu`) as
     a nested shell and never remembers it, except a system POSIX shell at
     the top of a direct exec, whose `-c` script is read for its programs;
     LEN-25 and LEN-38);
   - a write directly inside a credential folder of the home directory
     (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`, and the files
     `~/.netrc` and `~/.pgpass`).

   At Full access no other write asks. **Nothing on the list is ever remembered:**
   both halves carry no subject, so no scope the owner picks can silence them.
   **It reads commands and file writes only** — nothing typed into a terminal is
   examined, and the Full access warning says so. The list is small, closed and
   tested. It is a **seatbelt, not a boundary**: it recognises a command by its
   shape, and a program nobody listed is not recognised.
5. **The owner alone changes any of it.** The level and the exceptions are the
   computer owner's by the row, never by a drive role; a drive admin who did not
   enrol the machine is refused.
6. **Nothing existing is widened by a migration.** Rows that existed before keep
   their stored values. A computer paired before levels existed carries none until
   its owner chooses one — in the environment's settings, or in the single dialog
   Desktop shows the next time it connects — and today's Desktop does not connect
   it until then. No local limit is carried: the daemon enforces the level alone,
   and Desktop builds from before access levels enforce their own switches in the
   worker bundled with them. The three Desktop switches are no longer written for
   a new pairing.

## Consequences

- **Settings get simpler.** The "Operations PageSpace may request" checkboxes and
  the three Desktop switches are gone. The computer's row shows its status and its
  level on one line and offers one control; widening to Full access is one
  confirmed step with the same warning everywhere.
- **A level change needs no restart.** It reaches a connected machine as a signed
  update and takes effect on the next request. After a reconnect the machine
  starts at Ask me and takes the level PageSpace sends on the new connection
  (corrected 2026-12-06: it is PageSpace's level, not the one the machine held
  before, and Full access asks until the machine has signed for it again).
- **A CLI policy file keeps its meaning.** A policy that does not pre-approve
  commands keeps commands asking even at Full access; the daemon says so in one
  line, and `pagespace env policy` shows what the file would apply at Full access.
- **The card says why it asks.** A request held at Full access names the reason in
  the machine's own words — the always-ask list, or an exception for this
  assistant.
- **A stored Ask me exception outlives the level it was chosen at** (added
  2026-12-06, from the alignment review). Ask me is offered only while the
  computer is at Full access; one already stored stays when the level is
  lowered. It does nothing at any other level — the computer already asks — and
  applies again when the computer returns to Full access, so lowering a level
  for a while never silently forgets a restriction. Removing it is the owner's
  call; only a NEW Ask me is refused off Full access. Until this was written
  down, the settings control's whole-list save was refused with the stored one
  in it, and the owner could not add another exception.
- **A lowering is enforced by PageSpace before the machine acknowledges it**
  (added 2026-12-06, from the post-merge review — LEN-19, LEN-20). Ask me and
  Full access sign the same operations, so PageSpace cannot refuse its way to
  "ask"; until then a lowering from Full access took effect only when the machine
  acknowledged it, up to a heartbeat later, and commands ran with no click in the
  meantime. PageSpace now marks every command and terminal it signs as "decide at
  most at Ask me" unless the stored level is Full access **and** the machine has
  signed for Full access on the current connection. Lowering to Files only also
  ends every open terminal on the machine (as does a policy file that no longer
  allows terminals, at the next terminal input; closing one is always allowed,
  and an approved terminal is re-checked just before it opens), and PageSpace refuses terminal input
  for a computer whose stored level does not allow terminals. The cost, accepted:
  after a reconnect a Full access computer asks until it has signed for Full
  access on the new connection (the next heartbeat, at most one ping interval).
- **Accepted residual.** The seatbelt is a recognizer. An owner at Full access is
  protected from the common accident, not from every command; only operating
  system confinement would be a boundary, and the documents say so.
