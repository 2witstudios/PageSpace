# ADR 0009 — A person's own model key, through the credential plane

- **Status:** Accepted (preview; behind the `byok_model_key` feature flag, off for everyone until an admin enables it)
- **Date:** 2026-11-29
- **Deciders:** Jono (owner), 2026-11-29: "a feature flag in PageSpace admin where I can let people set their own API key — but I don't want to store the key myself … we have agent credentials now, we can use that … the zero-trust-compliant way".
- **Related:** ADR 0004 (agent account authority: the grant, approvals, delegations), ADR 0005 (credential plane: the store, the executors, the deploy topology), threat model `docs/security/agent-accounts-threat-model.md`. PR #1191 retired the old BYOK, which stored keys encrypted in the main DB (`user_ai_settings`); this ADR brings the feature back without storing the key in the main DB or in the web process.
- **Plan:** `Plans/BYOK/Plan — BYOK` (`v9nj6qhih7zl510vcbtnhlkt`), task codes BYOK-1..12.

## Question

How can a person pay for their own model calls with their own OpenRouter key, when PageSpace must never hold that key in the main DB or the web process, and the calls are made server-side, stream for minutes, take many steps per turn and may run with nobody present (workflows, crons, agent-to-agent)?

The options:

- **(a)** Keep the key in the browser and send it with each request. Rejected. It is readable by any XSS, it passes through the web process on every call, and an unattended run has no browser to send it.
- **(b)** Use the plane's existing `/v1/http/execute`. Rejected. It is a buffered one-shot request: 20 s, 2 MiB, and a 256 KiB release cap. A model step is a stream.
- **(c)** A sixth presenter, `inference-executor`, inside the credential plane, which streams one model call per grant. **Chosen.**

## Decision

1. **A model key is an agent account.** It is a user-owned `api_key` account with the reserved `providerSlug` `openrouter-model-key`, pinned to `https://openrouter.ai:443`. The plane stores it with an ingress `put` (write-only). No main-DB column, response or later web request carries it. The one exception is ingress: during the submission request, the web process holds the key just long enough to validate its shape and hand it to `put` (`setModelKey`). It is never persisted there and never present at inference time.
2. **It is never an agent's tool.** `authorize` (http_request) refuses it as `kind_not_supported`, `listAccounts` hides it, and `changeable` refuses every edit, binding and delegation on it. Only `setModelKey`, `removeModelKey` and `authorizeInference` touch it.
   Saves and removals of one person's key run one at a time across replicas, under the per-account advisory lock. A save whose lock is lost while the key is being stored never activates it. A key OpenRouter rejects never becomes active, even if the plane cannot revoke it at that moment.
   Before a save's first vault write, it records a cleanup reference (`model_key_cleanup_refs`: account and plane-tenant ids, no foreign key). It clears that reference once the write is known: committed, so the plane's own metadata references the material, or refused, so nothing was stored.
   - A key a save gives up on has its material deleted and its row removed. If the plane cannot delete it then, the cleanup reference stays.
   - The plane's abandoned-model-key sweep (`sweepAbandonedModelKeys`, on the orphan sweep's timer) reads references older than the orphan grace period. It deletes the material, which the plane's delete finds with or without plane metadata, then any row left, then the reference.
   - The reference has no foreign key, so it survives the account row and the person. Material from a write the plane never confirmed is erased even if they are deleted first.
   - A reference whose key was activated is only dropped.
   - The sweep settles a reference only while holding the person's model-key lock, the same main-DB advisory lock their saves and removals hold. A save that is still running, however stalled, keeps the reference from being touched. A save that loses the lock before sending its write never sends it.
   - The write itself is fenced. A save records its reference as the last step before sending its write, and a repeat record refreshes `recorded_at`. The write it sends names the fence (`fence: 'model_key_cleanup_ref'`). Under the per-secret writer lock that also serializes deletes, the plane admits that first write only while the reference exists and is not fenced (`admitFirstWrite`).
   - Before deleting, the sweep sets `fenced_at`, and it removes the reference only after the delete succeeded. A write still in flight, however late, either finished under the lock before the delete or is refused as `fenced` with nothing written.
   - A reference is cleared only by the save that committed or was refused, by an abandonment whose delete succeeded after a committed write, or by the sweep after a fenced delete.
   - Accepted residual, shared by every account kind's plane writes: the fence relies on the plane's per-secret writer lock. If the plane's DB connection dies while an Infisical write is in flight, the plane loses that lock. If the write then lands after the sweep (15 minutes or more after the save recorded its reference) has deleted and cleared, nothing references it. Closing that needs plane-wide work: carry the writer lock's loss signal into every plane write and bound Infisical calls with explicit timeouts. It is a follow-up for the plane, not for model keys.
   - The plane's main-DB role needs `SELECT, UPDATE, DELETE` on the table.
   - The sweep pages past references it cannot finish yet.
   - PageSpace-Deploy `fly/plane-main-db-role.sql` grants it.
   Every model-key lookup reads all of the person's model-key rows, not the capped account listing.
3. **New presenter `inference-executor`.**
   - It resolves `api_key` only, and `api_key` reaches no executor besides HTTP and relay.
   - Its method set is `POST`. Generic canonicalization refuses it, the same way `ssh-executor` is handled. The executor also refuses any account that is not a model key (`kind_not_resolvable`).
4. **One grant per upstream request.**
   - `authorizeInference` canonicalizes the exact body text: `POST /api/v1/chat/completions`, `content-type: application/json`, the SHA-256 of the body bytes, and `model` bound as a resource. It issues a one-use grant of at most 60 s, with `agentPageId: null` and `callerCeiling` empty.
   - The plane recomputes the digest over the body it actually received, so a body changed in between is `digest_mismatch` and nothing is sent.
   - The key belongs to the person's model calls, not to an agent page. A scoped token limits which drives a caller can reach, not whose key pays.
5. **The human.**
   - A live session stands for the person.
   - When nobody is present, a delegation does, written when the key is added: `agentPageId: null`, scope = this origin and this operation only, 365 days. That covers every unattended run the person owns: workflows, crons, agent-to-agent and compaction. No ADR 0004 shape changes: a delegation with `agentPageId: null` already existed for the global assistant.
6. **Approval is a bounded policy.**
   - Operation `{ class: 'write', name: 'openrouter.chat_completion' }`: it spends money but is neither irreversible nor privileged.
   - Trigger `irreversible_only`, with limits of 1,200 uses an hour, 1 GiB of request bytes an hour and 12 concurrent calls.
   - The person never sees an approval card. A ceiling is a refusal (`limits_exceeded`), never a prompt.
7. **The stream.** The route is `/v1/inference/stream`. Steps:
   1. Verify the HMAC on the plane call.
   2. Parse the grant.
   3. Gather the facts: the main-DB row, the delegation, and the plane's `describe`. The pinned origin must be OpenRouter, read from the plane, never from the row.
   4. Pass the grant gate: verify the grant and consume its one-use nonce.
   5. Reserve usage.
   6. Audit `allowed`.
   7. `resolve` the key and send over pinned-address HTTPS to `openrouter.ai`, with no redirects, no upgrades, `accept-encoding: identity`, 10 min and 64 MiB.
   8. Stream back. The key is removed from every byte in its raw and `Bearer` forms, safely across chunk boundaries. Only `content-type` (`text/event-stream` or `application/json`) and OpenRouter's status are released.
   9. Record the outcome (`executed` or `unknown`) when the stream ends.

   If the web process disconnects, the upstream call is cancelled.
8. **One decision about whose key runs (web).** `decideModelKeySource` returns `user_key` only when every one of these holds:
   - the deployment is not on-prem;
   - the backend is OpenRouter;
   - the flag is on for the person;
   - the person has an active model key;
   - **no org governs the call or its content.** That covers the call's drive, its content drives (an agent's home drive, its context drives) and derived content (memory distilled from an org, discovery over org conversations);
   - **the person funds the call.** It runs in no drive, or in a drive they own, whose wallet is their own money. In someone else's drive that drive's wallet may pay, so the call stays on PageSpace's key;
   - **the conversation has never run on PageSpace's key.** A managed turn may have read an org's content into the history, and every later turn replays that history. So a conversation can move from the person's key to PageSpace's, but never back. The durable signal is a row in `model_key_managed_conversations`. The provider factory writes it **before** every managed call that names a conversation, whoever makes the call, since conversations are shared. A chat turn writes it at its own decision, and a workflow run once its conversation exists, both before anything is saved. The mark is keyed by conversation alone and names no person. A managed `ai_usage_logs` row for the conversation is the record for older conversations.

   Otherwise it returns `managed`. It returns `refused` (`byok_unavailable`) in two cases, both for a person with a key: the plane is not configured, or the flag lookup failed (the state is unknown, so the call is not quietly billed to PageSpace credits). The credit gate, the provider factory and billing all act on that one decision. If the provider that actually runs is not OpenRouter (the saved selection changed between the gate and the factory), the factory refuses the call. It never applies a `user_key` decision to another backend.
9. **On the person's key, no org content reaches the model.** These are enforced where the content is read, not by the decision alone:
   - **Tools.** The tool boundary that already judges org model allowlists (POL-8, `actor-permissions.ts`) refuses every org drive on a `user_key` run, whatever the allowlist says. This covers page reads, drive listings and searches, and command pages injected into the prompt. Because of this, a turn on the person's key never adds org content to its conversation.
   - **Assistant context.** No org drive in view, no org drive in the workspace summary or the agent list, and no memory distilled from an org (`memoryOrgIds`).
   - **Background passes.** Memory discovery, integration and compaction, and chat compaction, decide on the orgs and drives their input carries. A turn's compaction inherits the turn's key: a managed turn's compaction stays managed, even before that turn's usage row is written.
   - **Nested runs inherit the caller's key** (`upstreamKeySource`: the run's own key, else the key a gate decided, else PageSpace's key for any run that judges a model but names none, such as voice). The key travels with the call: through the signed agent-dispatch payload (`callerKeySource`) for session workers (`spawn_session`, `send_session`), and through the gate's decision for a channel mention's `ask_agent`.
     - A caller on PageSpace's key keeps the child there, because the child's message may carry org content. That includes the images it makes.
     - A caller on the person's key refuses a child that would run on PageSpace's key (409, `byok_key_mismatch`), because the child's answer may carry org content back.
     - `read_session` never returns a transcript from a conversation that ran on PageSpace's key to a caller on the person's key.
   - **Content reached through another drive** (a calendar event shared into a personal drive) is judged by its home drive.
   - **Unknown outcomes.** A plane exchange that breaks after the request was sent reports `outcome_unknown`, not `upstream_unreachable`, so it is never re-sent automatically.
10. **No silent fallback.** On `user_key`, the provider is OpenRouter with a plane-backed `fetch` and no key. Every refusal is answered as an OpenRouter-shaped error the person reads in chat. Nothing routes from there to PageSpace's key, and `OPENROUTER_BASE_URL` never applies.
11. **Billing.**
    - A `user_key` call takes no credit hold and lifts the pro-tier model gate, ask_agent and workflows included. The admin-only provider gate and org allowlists still apply.
    - A page webhook run on the owner's key is still bound by the webhook daily limit (`WEBHOOK_DAILY_EXPOSURE_CAP_CENTS`), counted from the day's recorded `user_key` cost (every use of the key, chats too) plus an estimate for runs still going. A run refused before the model counts nothing; one that fails later counts the rounds it recorded, and an estimate for the call that failed if that may have been billed. A consulted agent and its compaction count the same way. Scheduled, manual, calendar and Zoom runs on the owner's key have no daily limit.
    - Pulse decides whose key runs once it knows the drives and orgs its content comes from, then gates. On the person's key it takes no hold.
    - An `outcome_unknown` answer (the call may have run and been billed by OpenRouter) uses a status the AI SDK does not retry, so it is never sent again automatically.
    - `ai_usage_logs.key_source = 'user_key'` is recorded, and the call is never settled, reconciled (`cost-reconcile`) or re-settled by the orphan sweep (`credit-backfill`).
12. **Feature flag.**
    - `feature_flags` holds a flag's default and `feature_flag_user_overrides` holds per-person settings. The keys are fixed in code (`FEATURE_FLAG_KEYS`).
    - A flag nobody set is off. `byok_model_key` is off on-prem whatever is set.
    - Admins change flags in Admin → Feature Flags (audited `admin.settings.changed`).
    - When the flag is switched off for someone, their key is no longer used, and Settings still offers to remove it.

## Invariants (each is a test)

| # | Invariant | Test |
|---|---|---|
| I1 | The key is never in the main DB, a response or the web process (beyond the ingress request that hands it to the plane) | `model-key/__tests__/route.test.ts` (canary), e2e canary sweep |
| I2 | One grant per upstream request; replay, changed body and other run are refused before sending | `executor/__tests__/inference-executor.test.ts` |
| I3 | Only `https://openrouter.ai:443/api/v1/chat/completions`, read from the plane's binding | `inference-executor.test.ts`, `authorize-inference.test.ts`, `plane-inference-fetch.test.ts` |
| I4 | The key is scrubbed from the stream, including when split across chunks | `inference/__tests__/stream-scrubber.test.ts`, e2e |
| I5 | Audit `allowed` before send, outcome after the stream | `inference-executor.test.ts` |
| I6 | Org-governed calls never use a person's key, and a run on their key reads no org drive | `model-key-source.test.ts`, `actor-permissions-byok.test.ts` |
| I7 | A user-key call is never retried on PageSpace's key, nor automatically re-sent when its outcome is unknown | `model-key-source.test.ts`, `plane-inference-fetch.test.ts` |
| I8 | Spend is bounded (hourly and concurrent ceilings refuse) | `model-key.test.ts`, `authorize-inference.test.ts`, `inference-executor.test.ts` |
| I9 | A key is only ever the funder's: a call in someone else's drive, or funded by someone other than the caller, stays on PageSpace's key | `model-key-source.test.ts`, `image-generation-tools.test.ts`, `workflow-credit-gate.test.ts` |
| I10 | A conversation that ran on PageSpace's key never moves to the person's key | `model-key-source.test.ts` |

## Consequences

- A person's OpenRouter account sees the content of their own calls. That is the point. It is why I6 keeps org content off it.
- The plane is now in the token path for these people. When it is unavailable, their calls fail with a clear message, and PageSpace's key is not used.
- Each agent step costs one grant, one nonce write, one `describe`, one Infisical `resolve` and two audit rows. Q2 in the plan asks whether to cache the resolved key for the grant's TTL. The default is no cache, measured on staging.
- Voice (direct OpenAI) is out of scope. It keeps PageSpace's key and billing.
- A per-org "let members use their own keys" policy is a later slice. I6 is unconditional until then.
- An org member using their key in a personal space has an assistant that cannot read their org drives, and conversations that touched PageSpace's key stay on it. That is the price of I6 and I10, and the Settings card says so.
- Residual risk: memory discovery records which orgs' drives it read (D-OW-62), but not which orgs a global conversation it read may have drawn on. Its own passes treat global conversations as touching every org the person is in. The bio, style and rules it writes are filtered for personal, portable facts, not project content.
