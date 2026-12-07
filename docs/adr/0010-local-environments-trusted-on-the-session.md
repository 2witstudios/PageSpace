# ADR 0010 — A local environment is trusted on the owner's signed-in session

- **Status:** Accepted. Supersedes the ruling of 2026-09-09 recorded as "hardening B" (the machine verifies the owner's passkey before it runs a chat approval).
- **Date:** 2026-12-05
- **Deciders:** Jono (owner), 2026-12-04: no request asks for re-authentication; a device code plus a signed-in owner pairs a computer, and one click approves a request in the chat.
- **Related:** ADR 0007 (the Imago app — its line on approvals is updated by this decision), the threat model `docs/security/local-environment-bridge.md` (residuals R-13 and R-14), ADR 0011 (access levels and per-agent exceptions, which build on this one).
- **Plan:** `Plans/Local Environments — simple setup and approvals` (`bksgem94jpezcme1snokuhz2`), leaves LEN-1 to LEN-6.

## Question

Connecting a computer and approving what runs on it are the two most consequential
actions in a local environment. Until now each asked the owner to prove who they
are with a passkey: pairing a computer through PageSpace Desktop required a passkey
step-up and refused an account with none registered, and every approval in the
chat carried a WebAuthn assertion that the machine verified against passkeys it
had pinned at enrolment. Is that the right trust model?

## The ruling being superseded

On 2026-09-09 the epic added "hardening B": the owner's passkeys are pinned on the
machine at enrolment, and the daemon runs a chat approval only when it carries an
assertion from one of them. The reasoning was that the owner-only check lived in a
web route the machine cannot observe, so a server holding the signing key could
answer its own approval cards.

It was correct about the exposure and it priced the wrong thing. The owner was
asked to re-authenticate in the middle of ordinary work, an owner with no passkey
could not use chat approvals at all (residual R-14), and the passkey proved only
that *some authenticator was touched* — it never proved the owner understood the
request on the card.

## Decision

1. **Pairing is a device code plus a signed-in owner.** The code links the signed-in
   browser session to the app; that, the session and the CSRF token are the whole of
   it. No step-up token and no passkey assurance is required, and an account with no
   passkey registered pairs exactly as any other does.
2. **An approval is one click.** The card sends the owner's decision and the scope
   they chose. Nothing else rides a click: the assertion field is gone from the
   grant, and the route reads nothing but the decision and the scope. A client
   that predates this decision still sends an assertion; the route accepts that
   one field and never reads it, because refusing it would break that client's
   Allow and un-send nothing. Every other unknown field is still refused.
3. **Nothing about the owner's passkeys is stored, sent or read.** The machine
   credential carries the machine key and the pinned server key and nothing else.
   `pagespace env owner-keys` no longer exists. The `ownerCredentials` column is
   left in place so existing rows keep their stored values; it is not read, and no
   migration is added.
4. **What still protects the owner is unchanged, and lives on the machine.** The
   machine runs only the exact request it froze when it asked: it looks the
   challenge up, compares the re-issued request argument by argument and — new with
   this decision, closing a gap that predates it — by the grant's `argsHash`, which
   covers a file write's bytes; it refuses an approval that arrives after its
   expiry, names a challenge it never froze, or comes for another user; and a
   remembered approval covers exactly the programs or the command line the owner
   was shown.
5. **The terminal prompt does not change.** A daemon with a terminal still asks
   there and is answered there.

## Accepted consequence

**A compromised PageSpace server can approve requests itself — and can make an
approval standing.** A server that holds the signing key and stands where the
daemon dials can send a grant, read the challenge id and frozen request out of
the daemon's own `ask_pending` reply, and answer the card. The scope is its
word too, signed with the same key: nothing on the machine binds it to a
choice the owner made (until this decision, the passkey proof did). So such a
server can also sign `until_revoked` for a request the owner never answered
and obtain a standing approval of that request's programs. The machine's
checks still bound what such a server can do: it can only ever obtain a
request the machine itself framed — it cannot invent one or alter one — and a
remembered approval covers exactly the programs or the command line of that
request. While the server is compromised, a standing approval adds nothing to
what it can already do, which is to approve each request as it comes. What it
adds is persistence: the approval stays on the machine after the server is
recovered, until the owner revokes it. Nothing it does is without a trace:
every grant, refusal and result has an audit row on the server and a line in
the machine's own audit log, which records the scope that was signed.

**Where such an approval is recorded, and how it is removed.** On the machine,
in its approvals file (`~/.pagespace/env-approvals.json`), which is the one
authority for what it honours. Its audit log records the run: the line
`allow:click:<challengeId>:<scope>` when the command completes, or
`deny:runner_refused:<message>` when the runner fails after the approval was
stored (the approval stays in the file either way). Audit appends fail open —
a failed append is reported once on the daemon's stderr — so a missing audit
line is not proof that no approval exists; the approvals file is. The server
that minted it may never have written it into the approvals list — that list
is a mirror the click route writes — so the list learns of it from the
machine: every time the computer connects, its signed hello lists the
approvals it holds, and the server adds any it has no record of, labelled
"Found on the computer" (LEN-36). Once the server is honest again, the
approval therefore appears in the approvals list after the computer
reconnects, and Revoke in the list removes it from the machine over the
signed revoke frame, confirmed by the machine's signature. **Limits.** The
hello carries the newest 200 approvals that fit in half a frame of bytes and
leaves out any entry the server's schema would refuse; when it leaves anything
out it says its list is incomplete, and the server then adds but removes
nothing. The account list shows the newest 500 approvals across all of an
owner's computers. An approval that already has a mirror row stays listed
either way; one that has none and falls outside those bounds is not listed,
and the owner removes it on the computer itself. Approvals scoped for 30 days
or until revoked are entries in the approvals file: delete them (deleting the
file removes every one). Approvals scoped to a chat or until the daemon stops,
and any the daemon could not write to the file, live only in the daemon
process: stop every `pagespace` daemon on that computer — a reconnect does
not clear them — then delete the file entries, then start it again. A compromised
server may instead have written its own mirror row, labelled as a click: the
"Found on the computer" label marks an approval the mirror had no record of,
not every approval such a server minted. The sync only shows approvals: the
hello's list travels machine → server, and nothing in it can create an
approval the machine honours (the server-signed approval intent above is the
one way a server can, and it is what this paragraph accounts for). (The wording before 2026-12-07 said the owner could
see it "once the server is honest again" while nothing put it in the list; the
founder accepted the correction and this mechanism on 2026-12-07 — LEN-35.) That bound is accepted as the price of a flow that does not ask
the owner to re-authenticate. **The founder accepted it on this wording on
2026-12-06.** The first wording of this decision, on 2026-12-05, said such a
server could not extend a single click into a standing approval the owner did
not choose. That was false — an independent review found it — and is
withdrawn. Residual R-13 is recorded as accepted on this bound; R-14 (an owner
without a passkey could not approve in the chat) is closed.

## Software already installed

The server changes when it deploys; a daemon already running on a computer
changes when its owner updates it. Each was read on `master` and checked against
this decision:

- A daemon that predates it still requires the proof and **refuses a click**
  (`approval_unproven`). Against a server before LEN-36 it connected and ran what
  its level pre-approves, and only a click-approved operation was refused. Since
  LEN-36 (2026-12-07) its `hello` carries no `approvals`, the server refuses that
  hello as malformed (1008), and such a daemon — like any daemon that predates
  LEN-36 — does not connect at all, so it runs nothing, pre-approved or not.
  Nothing the server does can change that, and nothing tries to: updating the
  software on that computer is the fix (D-7 of the LEN-36 plan: no back-compat
  while nobody depends on the feature).
- The server answers that refusal the way it did before this decision — the
  question goes back, it is never burnt, and the owner is told to update the
  software or approve in the terminal on that computer. Burning it is the
  failure #2599 fixed; with older daemons in use it would have returned.
- A client that predates it still sends the assertion and the per-operation
  `serverPolicy`. The first is accepted and never read; the second is refused
  with the name of what replaced it, the access level, and is never re-read as
  one.

The rows, with the file that makes each true, are in the posture document under
"Software already installed, against this server".

## Considered and not adopted

- **A sandbox around the level that does not prompt**, which is how other coding agents
  bound it. Not adopted: the founder's purpose for a local environment is control of the
  whole computer, not of one folder. The always-ask list is a seatbelt and is not presented
  as a boundary.
- **Keeping remembered approvals on the server instead of on the machine.** Not adopted: the
  machine decides what runs, from what it remembers and its own policy. The server mirrors
  that list for display and revokes from it; the one way it can add to it is the accepted
  consequence above.

## What this does not change

- Grants are still signed per request by the key the enrolment pinned, bound to
  this frame's arguments, and refused when stale, replayed or re-bound.
- The owner-only rule for approvals, pairing and settings is still enforced on the
  server by the row's owner, and the reach rules for assistants are unchanged.
- Stop, revoke and the audit trail are exactly as before.
- The passkey remains available as a sign-in method and for the account-wide
  step-up other features use; it is simply not part of this surface.
