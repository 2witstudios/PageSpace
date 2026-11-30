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

1. **A model key is an agent account.** It is a user-owned `api_key` account with the reserved `providerSlug` `openrouter-model-key`, pinned to `https://openrouter.ai:443`. The plane stores it with an ingress `put` (write-only). No main-DB column, web variable or response carries it.
2. **It is never an agent's tool.** `authorize` (http_request) refuses it as `kind_not_supported`, `listAccounts` hides it, and `changeable` refuses every edit, binding and delegation on it. Only `setModelKey`, `removeModelKey` and `authorizeInference` touch it.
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
   - **no org governs the call or its content**.

   Otherwise it returns `managed`. If the plane is not configured it returns `refused` (`byok_unavailable`). The credit gate, the provider factory and billing all act on that one decision.
9. **No silent fallback.** On `user_key`, the provider is OpenRouter with a plane-backed `fetch` and no key. Every refusal is answered as an OpenRouter-shaped error the person reads in chat. Nothing routes from there to PageSpace's key, and `OPENROUTER_BASE_URL` never applies.
10. **Billing.**
    - A `user_key` call takes no credit hold and lifts the pro-tier model gate. The admin-only provider gate and org allowlists still apply.
    - `ai_usage_logs.key_source = 'user_key'` is recorded, and the call is never settled, reconciled (`cost-reconcile`) or re-settled by the orphan sweep (`credit-backfill`).
11. **Feature flag.**
    - `feature_flags` holds a flag's default and `feature_flag_user_overrides` holds per-person settings. The keys are fixed in code (`FEATURE_FLAG_KEYS`).
    - A flag nobody set is off. `byok_model_key` is off on-prem whatever is set.
    - Admins change flags in Admin → Feature Flags (audited `admin.settings.changed`).

## Invariants (each is a test)

| # | Invariant | Test |
|---|---|---|
| I1 | The key is never in the main DB, the web process or a response | `model-key/__tests__/route.test.ts` (canary), e2e canary sweep |
| I2 | One grant per upstream request; replay, changed body and other run are refused before sending | `executor/__tests__/inference-executor.test.ts` |
| I3 | Only `https://openrouter.ai:443/api/v1/chat/completions`, read from the plane's binding | `inference-executor.test.ts`, `authorize-inference.test.ts`, `plane-inference-fetch.test.ts` |
| I4 | The key is scrubbed from the stream, including when split across chunks | `inference/__tests__/stream-scrubber.test.ts`, e2e |
| I5 | Audit `allowed` before send, outcome after the stream | `inference-executor.test.ts` |
| I6 | Org-governed calls never use a person's key | `model-key-source.test.ts` |
| I7 | A user-key call is never retried on PageSpace's key | `model-key-source.test.ts`, `plane-inference-fetch.test.ts` |
| I8 | Spend is bounded (hourly and concurrent ceilings refuse) | `model-key.test.ts`, `authorize-inference.test.ts`, `inference-executor.test.ts` |

## Consequences

- A person's OpenRouter account sees the content of their own calls. That is the point. It is why I6 keeps org content off it.
- The plane is now in the token path for these people. When it is unavailable, their calls fail with a clear message, and PageSpace's key is not used.
- Each agent step costs one grant, one nonce write, one `describe`, one Infisical `resolve` and two audit rows. Q2 in the plan asks whether to cache the resolved key for the grant's TTL. The default is no cache, measured on staging.
- Voice (direct OpenAI) is out of scope. It keeps PageSpace's key and billing.
- A per-org "let members use their own keys" policy is a later slice. I6 is unconditional until then.
