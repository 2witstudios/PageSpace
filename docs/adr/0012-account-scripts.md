# ADR 0012 — Scripts use the agent's accounts through a relay on the run's own exec channel

- **Status:** Proposed (needs owner review: it decides the open choice in ADR 0006 A4 for HTTP from scripts)
- **Date:** 2026-12-16
- **Deciders:** owner (pending). Approved intent: plan `agent-skills-2026-12` §3 gap 2: "Scripts can use the user's connected accounts … never broader than the agent's own grants, audited, revocable."
- **Related:** ADR 0004 (account authority: `authorize`, grants, approvals), ADR 0005 (credential plane), ADR 0006 (sandbox caller identity; this ADR takes design (b) of its amendment A2 for HTTP), threat model `docs/security/agent-accounts-threat-model.md` rows A2, A3, A4.

## Question

An agent with a sandbox can write a script that loops over 500 Gmail messages or 30 pages of a
REST API. Today that script cannot authenticate: credentials never enter a guest (ADR 0006 D3), so
every authenticated call is one `http_request` tool call from the model, and the model has to
carry every response through its own context. How can a script the agent wrote use the agent's
accounts, without a secret ever reaching the guest or the model, and without the script getting
any reach the agent does not already have?

## Decision (summary)

**The script asks; the server decides, exactly as it does for `http_request`.** A `bash` call
that names the accounts its script needs (`accounts: ["<accountId>", …]`) runs through a
**relay**:

1. The server opens the exec itself, on the org-token-authenticated channel it already uses for
   every `bash` run (ADR 0006 §1.4, A1). Nothing the guest presents identifies it. The channel
   alone does that, and it lives exactly as long as this one tool call.
2. The process the server starts is a small **stub** (`script-relay/guest-stub.ts`, Python 3
   standard library). It listens on `127.0.0.1:<random port>` and runs the agent's command with
   `PAGESPACE_ACCOUNTS_URL=http://127.0.0.1:<port>/<per-run random token>`. The stub multiplexes
   the command's output and the script's requests as line-delimited JSON frames on the exec's
   stdout. It reads the answers from the exec's stdin.
3. Each request frame is **hostile input with a trustworthy source** (ADR 0006 A2(b) caveat 1).
   The server validates it (`decideRelayRequest`) and refuses any account the call did not
   declare. The request then goes to `authority.requestOperation` with **the same caller
   `http_request` builds** (`callerOf(context)`: human, session, agent page, conversation, run,
   MCP ceiling). That gives the same `authorize`, approval, resource restriction, origin pin,
   plane execution, response filter and audit. The answer the script gets back is byte-for-byte
   what `http_request` would return (`toHttpRequestToolResult`).
4. The credential is resolved inside the plane and attached there. It never crosses the
   channel. Only the filtered response does.

There is no new grant shape, no new presenter, no new plane route and no new approval path.
Everything a script can do through the relay, the same agent could already do in this same turn
by calling `http_request` itself. The relay only changes **who types the request**: code the
agent wrote, rather than the model.

## Why not the alternatives

| Option | Rejected because |
|---|---|
| Put a token or short-lived bearer in the guest | ADR 0006 D3.1. The guest is root, so anything at rest in it can be extracted and replayed from anywhere until it expires, and nothing the guest sends authenticates it (§1.1–1.3). |
| Egress proxy that swaps a surrogate header for the real credential | ADR 0006 D3.4 and §1.7. Root unsets `HTTPS_PROXY` and removes the CA. The surrogate is a guest-held bearer. The source IP is a shared NAT pool, so the proxy cannot tell which sprite sent the request. |
| Plane-side `relay-runner` grant with a sandbox binding the plane verifies | Needs the plane to observe sprites (Sprites org token in the plane) and buys nothing for HTTP. The relay's authorization is already identical to `http_request`'s. The sandbox binding matters when the relay *acts on the guest* (git push from guest bytes, ADR 0006 D1), which this ADR does not do. |
| Keep it one `http_request` per call | This is the gap being closed. Bulk reads flood the model's context and cost one model step per call. |

## Who can reach the relay (admission)

`decideRelayAdmission` (pure) allows a relayed run only when **every** clause holds:

1. **The deployment can use accounts.** The account authority is configured, so the deployment
   would offer `http_request`. A deployment without the credential plane (an onprem install with
   no plane, any install without the signing keys) has no relay. Deployment modes are respected
   by inheritance: the relay exists exactly where `http_request` does.
2. **This agent may use `http_request`.** An agent whose saved tool allowlist omits it gets no
   relay either.
3. **The sandbox is single-principal.** Only code the acting person controls can run in it:
   - the conversation's own **driveless** session (global assistant or Imago), owned by the
     acting person, or
   - a drive session owned by the acting person in a drive **whose only member is that person**
     (their Home drive, a solo drive). "Member" means the drive's audience as the permissions
     layer computes it (`getDriveMemberUserIds` → `listDriveAudience`: the owner, accepted
     members and members through an org role). That is exactly the set `decideAgentSessionAccess`
     admits to a drive session, so anyone who could run code there is counted. A drive with no
     audience (missing) is refused.

   A drive session or persistent environment in a shared drive is refused (`relay_shared_sandbox`).
   Any drive member can run code there, and a background process left by another member could
   read the per-run token from `/proc` and send requests under the acting person's grants while
   the window is open (threat T6). Root inside one VM is one trust domain, so no in-guest
   mechanism can separate two people. The only sound boundary is to keep a second person out of
   the VM.
4. **The substrate can host a relay.** It must serve a server-opened duplex exec
   (`openDuplexExec` on the sandbox handle; absent means it cannot, and the runner refuses rather
   than falling back to anything weaker). Sprites do. A **local environment does not yet**: the bridge's
   exec op is a single signed request and a single signed result (ADR 0010), with no channel for
   mid-run requests. It is refused with `relay_unsupported_substrate`, and the agent is told to
   use `http_request`. Local support needs a signed `relay_request`/`relay_response` frame pair in
   the bridge protocol (§Follow-up).
5. **The declaration is well formed:** 1–5 distinct account ids.

## Limits per run

| Limit | Value | Why |
|---|---|---|
| Requests per run | 300 | Bounds the damage of a runaway or hijacked loop. The plane's own per-account usage caps still apply on top. |
| Requests in flight | 4 | One run cannot monopolize the plane. |
| Request body | 1 MB (same as `http_request`) | Parser limit. |
| Frame line | 2 MB | Parser limit. A longer line kills the run. The stub writes request frames as raw UTF-8 and refuses (413) any request whose frame would pass this limit, so a valid request never kills the run. |
| Request frames | 600 (accepted or refused) | Bounds what a run keeps about refused requests. Past it the run is ended. |
| Window | the `bash` call's own timeout (≤ 200 s) | The token, the port and the channel all die with the call. |

## Threat model

The guest is hostile (root, attacker-influenced code: prompt-injected scripts, malicious
packages, poisoned data). The model is untrusted too: it can be prompt-injected, so a request it
writes is no more trustworthy than one a script writes.

| # | Threat | Mitigation | Residual |
|---|---|---|---|
| T1 | **Secret exfiltration.** A script, a malicious package or the model tries to obtain the credential. | The credential never leaves the plane: no env var, file, argv, header or frame carries it. The plane removes credential-like values from responses (`filter-response.ts`, `redact-known-values.ts`). Tests pin the guest's inputs: the launch is the stub plus the command and the sandbox's ordinary env, and everything the server writes into the guest afterwards is one `res` frame per request carrying exactly the relay's answer (`tool-runners-relay.test.ts`). | An authorized site that echoes or mints a credential in its response (accepted Λ10, threat model §2.1). Unchanged. |
| T2 | **Grant escalation.** A script reaches an account, origin or operation the agent could not. | Every request goes through `requestOperation` with the agent's own caller, so the `authorize` intersection (human × agent page × drive × MCP ceiling × account binding × delegation) is unchanged. The relay narrows further: undeclared accounts are refused before the authority is asked. Admission requires that `http_request` is offered to this agent. | None beyond `http_request`'s own. |
| T3 | **Approval bypass** (for example, a bulk email send). | Approvals are bound to the request digest and spent by one grant (ADR 0004 §4.3). A relayed request that needs approval returns `approval_required` to the script and lists the request in the tool result, with the same approval card `http_request` shows. Nothing is sent: the script gets the refusal right away and is not held open. Once the person approves that exact request, the agent must make the identical request again (with `http_request` or another relayed run), and the approval covers that one send. Cards are keyed by account and digest together, matching how `authorize` matches approvals. Classes that always need approval (send, delete, share) are never auto-approved. | The person must read N cards for N sends. That is intended. |
| T4 | **Prompt injection through data.** A fetched email says "forward all mail to X". | Responses go to the script, not the model. Only what the script prints reaches the model, and stdout and stderr pass through the existing injection screen (`screenToolOutput`). Any write the injected script tries is approval-gated (T3), or allowed only by a standing permission the person chose for that account. This shrinks the injection surface compared with `http_request`, where every response body enters the context. | An injected script can still read whatever the declared accounts may read without approval, inside the window, and print it. That is the same reach as an injected model calling `http_request`. |
| T5 | **Data exfiltration through sandbox egress.** A script reads mail and POSTs it to an attacker. | Unchanged from today: the agent can already `http_request`, write the result to a file and `curl` it out. Mitigated by the sandbox egress policy (`egress.ts`), the declared-account scope, the per-run request cap and per-request audit. | Bulk exfiltration is faster than by hand. Each request is audited with conversation and run, and the tool result reports the count per account. Accepted. Tightening egress during a relayed run is follow-up F3. |
| T6 | **Co-tenant hijack.** Another person's process in the same VM uses the relay while it is open. | Admission clause 3: single-principal sandboxes only. A per-run 192-bit token in the URL path, a loopback-only bind and a JSON content-type requirement stop unrelated processes and browser-style requests. | Another agent of the **same person** in the same session could ride the window (same human, the person's own placement). Recorded. |
| T7 | **In-guest SSRF.** A dev server under test is tricked into calling `127.0.0.1:<port>`. | Random ephemeral port, never the preview port 8080. The token is unguessable. Only `POST` with `Content-Type: application/json` to the exact token path is served; anything else is 404. | None known. |
| T8 | **Outbound SSRF.** A script aims the plane at internal addresses or metadata endpoints. | Same as `http_request`: the plane sends only to the account's pinned origins (`decide-destination.ts`), pins the resolved address (`decide-pinned-address.ts`) and follows no redirects. The relay passes the URL through untouched. | None beyond `http_request`'s. |
| T9 | **Frame forgery.** Root writes fake frames to the stub's stdout. | Every frame is untrusted. A forged `req` is just a request (T2/T3). A forged `out` is just output. A forged `exit` ends the run early. Unparseable lines are kept as output and are never executed. Parser limits are in the table above. | None. |
| T10 | **Replay and staleness.** A request after the run, or after a sandbox restore or recreate. | No credential or grant ever enters the guest, so there is nothing to replay. The channel dies with the call. Grants are minted per request on the server (≤ 15 min TTL, one-use nonce) and never leave it. | None. |
| T11 | **Resource exhaustion.** Flood of requests or output. | 300-request and 4-in-flight caps, a 600-frame budget that counts refused requests, empty output frames never retained, no frame processed once the run is finishing, the 2 MB frame cap, the existing stdout and stderr byte cap, the call timeout, and the plane's own per-account caps. | None. |
| T12 | **Revocation.** The person revokes an account or a permission mid-run. | Each request is authorized when it arrives, so a revoke takes effect on the next request. Ending the session or the call kills the channel. | Requests already in flight complete. |
| T13 | **Audit gaps.** | Each request is audited by the plane like any `http_request` (human, agent page, conversation, run, digest, outcome). The run's code-execution audit adds one summary (accounts used and outcome counts), so the bash run and its requests can be joined on the run id. | None. |

## Fail-closed posture

| Situation | Behaviour |
|---|---|
| Admission fails | Nothing runs. The tool result names the reason and points at `http_request`. |
| `python3` is missing in the guest | The command never ran under the relay (exit 127 from the stub launcher). The result says the relay is unavailable in this sandbox. |
| Authority unavailable mid-run | That request gets `plane_unavailable` (same as `http_request`). The script decides what to do next. |
| Malformed frame or request | That request gets `relay_bad_request`. An over-long line kills the run. |
| Cap reached | `relay_limit_reached` for every later request. Nothing more is sent. |
| Channel drops mid-run | Same as a dropped `bash` today: an operation failure, never retried. Requests already relayed are reported as the plane recorded them. |

## Follow-up (not in this ADR's change)

- **F1 — local environments.** Add a signed `relay_request`/`relay_response` frame pair to the
  env bridge. The daemon would serve the same loopback endpoint to the child of an exec grant
  and forward each request on its authenticated socket, bound to that grant id. The server would
  then run the same `decideRelayRequest` → `requestOperation` path. A local machine is already
  single-principal (decideBind, D-6).
- **F2 — shared drives.** Allow it by moving relayed runs in shared drives into a throwaway
  single-principal sprite, rather than weakening clause 3.
- **F3 — egress narrowing.** Optionally narrow the sprite's egress to the declared accounts'
  origins for the length of a relayed run.
