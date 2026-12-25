# Runbook: Data Subject Requests & Erasure SLA

**Issues:** #906, #908, #919, #913, #912 · **Articles:** GDPR Art 17(1), Art 12(3), Art 17(2), Art 21
**Audience:** Security/compliance operators + on-call

## Overview

Every Right-to-Erasure request is recorded in the `data_subject_requests` (DSR)
table and executed by a **durable, queued, retried** pipeline rather than a
single best-effort HTTP request. The DSR row is the legal evidence that the
request was received and resolved within the statutory **30-day** window
(Art 12(3)).

```
DELETE /api/account            (self-service)        ┐
POST  /api/admin/gdpr/erasure  (admin escalation)    ┴─► create DSR row (status=pending, slaDeadline=received+30d)
                                                          ├─ best-effort Stripe customer delete (web)
                                                          ├─ bump tokenVersion (lock the subject out now)
                                                          └─ enqueue pg-boss `account-erasure` job ─► status=queued
                                                                                                      │
processor worker (account-erasure, retry+backoff) ◄───────────────────────────────────────────────┘
   runs the erasure plan, recording each step on the DSR row:
   drive-disposition → delete-avatar → log → anonymize-activity-logs →
   purge-ai-usage → purge-monitoring → revoke-integrations →
   email-suppression (#913) → ai-provider-erasure (#912) → purge-stream-state →
   security-audit → delete-user
   → status = completed | blocked | failed
```

## Request lifecycle / statuses

| status | meaning |
|--------|---------|
| `pending` | DSR row created, not yet enqueued |
| `queued` | durable job enqueued; jobId stored on the row |
| `in_progress` | worker is executing steps |
| `blocked` | a multi-member drive blocked deletion and no force escalation was granted — **needs human action** |
| `completed` | erasure finished; `completedAt` set |
| `failed` | a fatal step failed after the worker's attempt; pg-boss retries with backoff up to the cap |
| `cancelled` | request withdrawn |

SLA standing (`met` / `on_track` / `due_soon` / `overdue` / `breached`) is
computed from `slaDeadline` + `completedAt` and surfaced by the admin endpoint.

## Self-service erasure (`DELETE /api/account`)

- Requires the user to type their exact email as `emailConfirmation`.
- If the user still **owns drives with other members**, the request is blocked
  with `400` and the offending drive names — they must transfer ownership or use
  the admin escalation. Self-service **cannot** orphan co-members.
- Otherwise returns `202` with `{ requestId, status: "queued", slaDeadline }`.
- Idempotent: a second request while one is in flight returns the existing one.

## Admin force-delete escalation (`POST /api/admin/gdpr/erasure`) — #908

The escape hatch when a subject owns multi-member drives and ownership transfer
is impossible. Admin-gated; requires an explicit typed confirmation:

```json
{ "userId": "<id>", "forceDelete": true, "legalBasis": "<ref>", "confirmation": "ERASE <id>" }
```

`forceDelete: true` deletes the subject's multi-member drives too (orphaning
co-members) so the Art 17 obligation can be met. The DSR row records that an
admin escalated and the legal basis.

## Monitoring the SLA (`GET /api/admin/gdpr/requests`) — #919

Returns every DSR with its computed `slaStatus` plus a `summary` of counts. Watch
for `overdue` / `due_soon` open requests and `blocked` rows.

### Handling a `blocked` request

1. Inspect `blockedReason` (the multi-member drive names).
2. Either help the subject transfer drive ownership, or run the admin
   force-delete escalation. For a blocked request `forceDelete` counts as `true`
   when it is left out. After a transfer, send `false`: then drives that still have
   other members keep blocking.
3. Re-enqueue is automatic on a new escalation request.

See "Starting a request again" below for what both kinds have in common.

### Handling a `failed` request

`lastError` "Published sites have to be cleared first" is normal for a first
attempt: the worker deletes no drive that has a subdomain or custom domain before
the web app has recorded its site as cleared (`published-sites` in `stepResults`,
`clearedDrives`). The web app does so right after queueing, and again every ten
minutes. If it stays, look for a storage failure in the web app's log.

pg-boss retries fatal failures with backoff up to the attempt cap. If a row is
still `failed` after retries, inspect `lastError` and `stepResults`, resolve the
underlying cause (e.g. DB connectivity), and call the admin route
(`POST /api/admin/gdpr/erasure`) for the same user. Once the retries have run out
(24 hours after the last attempt started) it queues the same request again, so its
evidence is kept; before that it answers that the erasure is already in progress.
The same goes for a row that is still `in_progress` 24 hours after its last attempt
started: its process died. When `forceDelete` is left out, the request keeps what was
decided before; only an explicit `true` grants it.

A row that stays `pending` was never handed to the queue, because the web app stopped
in between. The same call queues it once it has been left alone for 15 minutes. If a
job had been queued after all, only the first one to start runs.

### Starting a request again

- If it can't be queued and no job can exist (the processor was unreachable or
  refused), the request can be started again at once: it is `blocked` again if it was
  blocked, otherwise `failed`. After a 5xx or a lost answer there may be a job, so a
  request tried in the last 24 hours has to wait until they are over.
- An explicit `forceDelete: false` never takes back a force-delete granted before.
- The admin and the legal basis (`legalBasis`, or `admin_escalation`) are recorded on
  the request, as `requeued` in `stepResults`. The request's own `legalBasis` stays.
- The person's current Stripe customer is deleted again, since they can have
  subscribed in the meantime, and they are signed out. `stripeCustomer` in the answer
  is `ok`, `skipped` (none, or not the cloud) or `failed`. `failed` doesn't stop the
  erasure: delete the customer in Stripe by hand. Its id and the reason are in
  `stepResults`.
- The published sites have to be cleared again before a drive is deleted.

## Sub-processor propagation

- **Email (#913):** on cloud/tenant, the worker suppresses the address at the
  email provider (Resend audience contact → `unsubscribed: true`). Requires
  `RESEND_API_KEY` + `RESEND_AUDIENCE_ID`; best-effort, never blocks erasure.
- **AI providers (#912):** the worker builds a per-provider manifest from the
  providers the user actually invoked. Gateway-routed cloud providers are
  recorded as ZDR-reliant; local providers are skipped; unrecognised providers
  are flagged `manual_review` in the step evidence — follow up manually.

## AI stream state (`purge-stream-state`)

`ai_stream_sessions` rows hold `parts` — a checkpoint of the generated message
buffer, i.e. message CONTENT — plus the streamer's id and display name.
Migration 0250 gave the table an `ON DELETE CASCADE` to `conversations`, so
erasing a user now takes the stream state inside THEIR OWN conversations with
them. This step covers what that cascade cannot reach: a **shared** conversation
accepts streams from any member with access, so rows carrying the subject's
`user_id` inside SOMEONE ELSE's conversation survive the cascade, as do all
`ai_pending_abort_intents` rows (that table has no foreign keys at all) and any
row left dangling before 0250's `NOT VALID` constraint landed.

The step is **fatal**: it is the only eraser these rows have — no TTL, no
retention sweep — so a swallowed failure would report a completed erasure with
the subject's checkpointed content still on disk. `stepResults` records
`streamSessions=<n> abortIntents=<n>`.

## Audit-table pseudonymization

Erasure does **not** delete `activity_logs` / `security_audit_log` rows (the hash
chain must survive). If a supervisory authority disputes that retention, use
`docs/security/gdpr-pseudonymization-runbook.md`.
