# Spike S3: browser worker substrate (outside the agent VM)

> **Date:** 2026-09-14 · **Epic:** Agent Accounts & Credential Broker (`j471yhv7p3abea7mlxrchdu1`) · **Gate:** L0 → feeds L5a (G6a) · **Decision served:** D-19 (answered: worker outside the agent VM; this spike picks the concrete substrate) · **Liability:** Λ7 (browser profile / cookies reachable from the agent runtime)
> **Method:** document only. Every claim is marked **[repo]** (read from this checkout, with `file:line`), **[vendor]** (quoted from the vendor's own page on 2026-09-14), **[3P]** (third-party report only) or **UNVERIFIED** (nothing primary found). Nothing was provisioned; no paid service was touched.
> **Constraint carried over from Codex (review `km6yrydf0sc08g6ikoikno7f` §"Phase 5"):** typed navigate/click/type/read only; no raw CDP, JS eval, storage/cookie APIs, extensions, downloads; profile and CDP endpoint unreachable from sandbox processes; login is *exclusive human-control mode* with agent control **and observation** revoked; capture only approved session state; a cookie jar is not a universal session.

## TL;DR and the D-19 recommendation

**Recommendation for D-19:** *a separate Sprite per browser session* (Option 1) — Chromium driven by a worker process inside its own Firecracker VM over a debugging **pipe** (no CDP port exists), reached from PageSpace only through the existing preview relay under a new `browser` holder kind, network-pinned to the account's allowed origins by a transport-origin (TLS-or-plaintext + host + port) egress allowlist below the browser with the Sprite DNS policy as a host-level backstop, destroyed after every session, with captured session state living only in Infisical. **Browserbase without 1Password** (Option 2, minus its persisted contexts) is the costed fallback if G6a's first probe — *Chromium boots inside a Sprite* — fails. **A `browser` service in the tenant compose** running `steel-browser` behind an egress proxy (Option 3) is the onprem path, not costed.

Why Option 1 wins (scores in §7): it is the only option where **no vendor holds post-MFA session state at rest** (custody rule, Control Board §"One custody rule"), the observation cut is a state machine we own end to end, the live pane reuses the relay we already run in production, and the marginal cost is a Sprite-hour, not a second vendor contract. Its one open risk is empirical, not architectural: Chromium in Firecracker is reported both ways by third parties (§3.1) and must be the first probe of G6a.

What Browserbase + 1Password *actually* offers today (§4.3) does not fit the epic: the Agentic Autofill approval flow is Early Access **inside Browserbase Director only**, with no developer API; the developer-facing 1Password path resolves plaintext in the caller and passes it to an LLM instruction, which violates invariant 1. Persisted Browserbase "contexts" are encrypted, reference-by-id, non-exportable stores of cookies/localStorage/IndexedDB — a second credential plane we cannot audit. If Browserbase is used at all, contexts stay off and session state is captured through our own executor into Infisical.

## 1. What the substrate must do (requirements, Given/should)

These are the observable behaviours G6a/G6b/G6c will test. They are derived from the epic's invariants, Codex's Phase-5 rewrite and the S3 brief; each is stated so a table-driven test over a pure function, or a probe against a real worker, can decide it.

**Isolation (Λ7)**
- R1. Given any process in the agent sandbox (root, full egress), should be unable to open a TCP connection to the browser's CDP endpoint, read its profile directory, or read its cookie store — and the doc must name the *mechanism* per substrate, not the intent.
- R2. Given the browser worker's control channel, should accept commands only from the server-side tool executor (web app), never from the sandbox; a sandbox-originated request to the worker's URL should fail before authentication is even attempted.
- R3. Given a browser session ends (normally or by reclaim), should leave no profile, cookie store or checkpoint containing session state on the substrate; the only durable copy is the approved capture in the credential plane.

**Typed control (Codex §Phase 5)**
- R4. Given the agent, should be able to invoke only `browser_navigate`, `browser_click`, `browser_type`, `browser_read` (text / a11y snapshot / screenshot) and `browser_wait`; raw CDP, `evaluate`, cookie/storage APIs, extension install, downloads and file-system access should not exist as tool surfaces.
- R5. Given a typed action, should be refused unless the worker is in `agent-control` state **and** the target frame's origin is in the account's allowed origins at the moment of use (frame origin checked atomically with the action, not at navigation time).

**Live view and human-control mode**
- R6. Given a user with `use` permission on the account, should be able to open a live pane and see the browser's pixels and interact with it, authenticated by the same grant-cookie mechanism the dev preview uses; any other drive member should get 404.
- R7. Given the human enters human-control mode, should observe: every queued agent action drained and refused, the agent-facing screencast / snapshot / read streams closed, and an auditable counter of agent-visible events that stays at **0** until the human exits the mode.
- R8. Given human-control mode, should show the browser-verified top-level and frame destinations in **trusted PageSpace chrome** (app origin, outside the iframe), so a page cannot forge the address it is impersonating.
- R9. Given human-control mode ends, should destroy the login context and hydrate a *fresh* agent context from the approved capture only; the agent never resumes inside the context the human typed into.

**Session capture (Λ8)**
- R10. Given a capture, should include only state for the account's allowed origins (plus explicitly approved auxiliary origins), in a declared format (§5), and be written to the store as kind `session` with the format tag; whole profiles are never stored.
- R11. Given an account whose session depends on device-bound or unsupported state (§5.3), should be marked "re-login by human" at capture time rather than silently storing a capture that will not hydrate.

**Network confinement**
- R12. Given the browser worker, should be confined to the account's allowed origins plus approved auxiliary origins, with the sandbox internal-surface deny list (`egress.ts:69-78`) and private-IP ranges always blocked, enforced **below** the browser at **transport-origin granularity (secure-or-plaintext transport + host + port)** for every browser-initiated request — navigations, subresources, `fetch`/XHR, form submissions and WebSockets — by a request-interception or egress-proxy allowlist keyed on origin, with DNS policy as a hostname-level backstop only; never by DNS alone and not only in `navigate()`. (*Amended 2026-09-15*: the first draft allowed "DNS policy or egress proxy"; DNS cannot express scheme or port. *Amended 2026-09-16, PR #2633 round 4*: a non-intercepting proxy sees `https:` and `wss:` to the same host:port as the same `CONNECT host:443`, so `https:`+`wss:` form **one policy unit** and `http:`+`ws:` another; an allowed origin `https://example.com` therefore also admits `wss://example.com`. Splitting them needs TLS interception, which is out of scope for v1, see §3.5.)
- R13. Given a top-level navigation or redirect to an origin outside the set, should be blocked at the network layer and reported as a typed refusal; a subresource fetch outside the set should be refused at the worker egress proxy (transport origin: TLS-or-plaintext + host + port, §3.5) and logged.

**Cost and lifecycle**
- R14. Given a browser session, should be billed through `sandbox-billing.ts` as a machine with the browser's *actual* CPU/RAM shape, not the default `{1 vCPU, 0.25 GB}` (`credit-pricing.ts:336-337`).
- R15. Given an idle browser session past the session's grant lifetime, should be destroyed (not hibernated) so no session state lingers on disk.

## 2. Where the browser worker sits in the existing topology

```
 PageSpace pane (app origin)                         trusted chrome: state badge, verified URL(s), "Sign in myself"
   │ iframe  https://bw-<accountSessionId>.preview.<apex>
   ▼
 apps/web middleware ── host rewrite ──▶ /api/dev-preview/host/browser/<id>/…      [repo] middleware.ts:141-160, 516
   │ /__pagespace/auth?grant=…  (60 s single-use grant → __Host-ps_preview cookie, 10 min, Partitioned)   [repo] preview-grant.ts:96-113, 217
   │ every request: isSessionUsable → authorizeHolder(browser) → decidePreviewForward         [repo] preview-access.ts:171-272
   ├── HTTP  ──▶ forwardPreviewRequest ── Bearer SPRITES_API_TOKEN ──▶ https://<browser-sprite>.sprites.app  (VM port 8080)
   └── WS   ──▶ apps/realtime preview-upgrade → tunnelWebSocketUpgrade (server dials the sprite)          [repo] preview-ws-tunnel.ts:110-229
                                                                                  │
 web app tool executor (server side) ── same relay, service path /control/… ──────┤   agent never talks to the worker directly
                                                                                  ▼
                                                    ┌──────────── browser Sprite (own Firecracker VM) ────────────┐
                                                    │ worker (Node, port 8080): typed driver · HumanControlState │
                                                    │   │ --remote-debugging-pipe (fds 3/4, no TCP port)          │
                                                    │   ▼                                                        │
                                                    │ Chromium  --user-data-dir=/tmp/ctx-<n> (ephemeral)         │
                                                    │ --proxy-server → worker egress proxy (transport-origin)    │
                                                    │ Sprite DNS policy = hostname backstop + deny internal      │
                                                    └──────────────────────────────────────────────────────────────┘
 agent Sprite (hostile) ── egress open ── ✗ private IPs always blocked · ✗ *.sprites.app URL needs org token (302 SSO) · no token in env
```

Facts this diagram rests on, all **[repo]**:
- The relay forwards to a `.sprites.app` upstream over the **org-wide** Sprites token from `SPRITES_API_TOKEN` (`sandbox-client/sprites.ts:607-609`), asserted `https:` + `.sprites.app` (`preview-proxy-policy.ts:76-91`), and refuses to forward unless the sprite URL is `auth: 'sprite'` (`preview-access.ts:262-270`). Possession of that token is full access to every sprite in the org; it lives only in the server.
- The sandbox environment is allowlist-only and the allowlist is **empty**: a sandbox receives exactly `NODE_ENV=development` and `PYTHONUNBUFFERED=1` (`sandbox-env.ts:88-109`). The GitHub token is injected per command, not into the environment (`git-tool-runners.ts:52-74`) — Λ1, unchanged by this spike.
- The relay layer names no sandbox: `forwardPreviewRequest` / `tunnelWebSocketUpgrade` take `spriteUrl` + token as parameters; what is closed is the holder union `workspace | env` (`dev-preview-core.ts:95`) and the host label map `{workspace:'ws', env:'env'}` (`preview-host.ts:16`). A `browser` holder kind (label `bw`) is the whole structural change.
- The sprite URL always proxies VM port **8080** (`preview-relay.ts:57`; verified live in the 2026-08 spike §3). One port is enough: the worker serves the viewer page, the screencast WS and the control API on it.
- `SpriteConfig` accepts `ramMB / cpus / region / storageGB`; the Sprite handle exposes `getNetworkPolicy / updateNetworkPolicy`, `createCheckpoint / restoreCheckpoint`, `proxyPort` (`@fly/sprites@0.0.1-rc37` `dist/sprite.d.ts:68-147`). The proxy WSS API (`/sprites/{name}/proxy`) also needs the org token **[vendor]**.

## 3. Option 1 — a separate Sprite per browser session

### 3.1 What runs where
A Sprite is created per *browser session* (one account, one run), named from a new keyspace `browser-sprite:v1` via the existing `spriteNameFor` / `checkSpriteUrlLabelFits` (`sprites.ts:1231-1245`; labels must stay ≤ 63 chars, see memory on Sprite URL labels). Inside it: a Node worker (the only CDP client) launches Chromium with `--remote-debugging-pipe` and a per-context `--user-data-dir` under `/tmp`, listens on 8080, and holds the `HumanControlState` reducer. The worker is the *adapter*; every decision it acts on (`decideBrowserAction`, `reduceHumanControl`, `restrictFrameOrigin`, `selectCaptureState`) is a pure function in `packages/lib` under Control Board §7.

**Chromium-in-Firecracker is the unverified premise.** One report (2026-01) says Chrome's zygote crashes because Firecracker lacks kernel capabilities Chrome expects even with `--no-sandbox --disable-gpu`, and falls back to Lightpanda **[3P]**; a later report says Playwright's Chromium failed only because of default-deny egress during install and ran once egress was opened **[3P]**. The Sprite kernel is `6.12.105-fly` x86_64 with `node`/`bun` present (2026-08 spike §1 **[repo]**). No vendor statement exists → **G6a probe #1: boot headless Chromium (Playwright's build) in a 2 vCPU / 2 GB Sprite, open a page, take a screencast frame.** Lightpanda is *not* an acceptable fallback for login flows (partial JS/DOM fidelity); the fallback is Option 2.

### 3.2 Isolation: can a sandbox process reach the profile, CDP or cookie store? — No, by five mechanisms
| Path a hostile agent process might try | Blocked by | Evidence |
|---|---|---|
| Read the profile / cookie DB from disk | Different VM, different disk. Firecracker isolation is the stated boundary (`FULL-EGRESS-ENABLEMENT.md:7-8`). | [repo] |
| Connect to a CDP port | There is no port: `--remote-debugging-pipe` binds CDP to fds 3/4 of the worker process only. Chrome ≥136 also refuses `--remote-debugging-*` on the default profile (`--user-data-dir` mandatory), which we satisfy. | [vendor] developer.chrome.com/blog/remote-debugging-port |
| Reach the browser Sprite over the network | "Private IPs are always blocked" and raw-IP connections are blocked unless resolved from an allowed domain; no inter-Sprite reachability is offered. | [vendor] docs.sprites.dev/concepts/networking; inter-Sprite: UNVERIFIED either way → G6a probe #2 |
| Reach `https://<browser-sprite>.sprites.app` | URL is `auth: 'sprite'`; without the org token the edge answers a **302 to SSO**, not the page (2026-08 spike §2 **[repo]**). The sandbox env carries no token (`sandbox-env.ts:109`). Defence in depth: add `*.sprites.app` to the agent sandbox's deny rules next to `INTERNAL_SURFACE_DENY_DOMAINS` (`egress.ts:69-78`). | [repo] |
| Ask the worker directly | The worker's control API accepts only requests carrying a server-signed instruction (Ed25519, ≤ 15 min, per Control Board §6 jwt rules) minted by the tool executor; the sandbox has no key. | design |

Residual: anyone holding `SPRITES_API_TOKEN` owns every Sprite, browser Sprites included. That is a web-process compromise, already the accepted boundary for the agent sandbox; it does **not** widen with Option 1. Sprite checkpoints are disk-only and would snapshot a live profile — R3 therefore forbids checkpoints on browser Sprites (`checkpoint-policy.ts` must exclude the `browser` holder).

### 3.3 Live view pane and the observation cut
Path (reuse, with one new holder kind):
1. Pane opens `GET /api/drives/<driveId>/…/browser-sessions/<id>/preview/open` (session auth, `isAllowedPreviewOpen` Sec-Fetch checks, then a new `authorizeBrowserHolder` — **owner-with-`use`** on the account, not `isPrincipalDriveMember`; the env rule "any accepted member may VIEW" at `preview-access.ts:141` is wrong for a login pane and must not be inherited).
2. Grant → 302 → `https://bw-<id>.preview.<apex>/__pagespace/auth?grant=…` → `__Host-ps_preview` (10 min, `Partitioned`, HMAC over `{k:'browser',h,u,s,e}`) exactly as today (`preview-grant.ts:96-217`).
3. Viewer HTML + assets over the HTTP relay (allowlisted headers, `frame-ancestors <appOrigin>`, `no-store`) — the page is ours, served by the worker, so no upstream `Set-Cookie` sanitisation concerns.
4. Screencast + input over the WS tunnel: `apps/realtime` verifies cookie, a *present* `Origin` must equal the preview origin (a handshake with no `Origin` header is not refused, `preview-upgrade.ts:82`), then the server dials the Sprite and pipes raw frames (`preview-upgrade.ts:80-136`, `preview-ws-tunnel.ts:144-150`). The WS **cannot outlive the cookie** (`maxLifetimeMs = cookie.expiresAt - now`, `preview-upgrade.ts:136`) — a login longer than 10 min needs the postMessage re-grant already designed for the dev preview (memory: dev-preview dedicated origin). This is a feature: revocation of the account or the session ends the pane within the cookie window, and `isSessionUsable` cuts it per request before that.
5. Inside the worker, the human WS is tagged with `{userId, sessionId}` from the verified cookie payload. The relay sets that as `x-ps-preview-principal` on the **upstream** connection only, *after* `selectForwardableRequestHeaders` has filtered the client's headers: the verified claims are a separate argument to both relay paths (the HTTP relay and the WS tunnel in `preview-upgrade.ts`), and the header is set on the filtered map, never added to `FORWARDABLE_REQUEST_HEADERS` / `FORWARDABLE_UPGRADE_HEADERS` (`preview-proxy-policy.ts:175-183`) — those allowlists pass *client* headers through, so listing it there would let a preview caller choose its own principal. A client-supplied `x-ps-preview-principal` is dropped by the allowlist exactly as today. The worker accepts the header only on the org-token-authenticated upstream connection. That alone is **not sufficient**. The edge strips `Authorization`, so the worker cannot tell an edge-relayed connection from any other connection to port 8080. Local callers are also inside the boundary: Chromium (page JavaScript can `fetch('http://127.0.0.1:8080')` unless the proxy refuses loopback) and any other process in the browser Sprite. *Amended 2026-09-16 (round 4):* the principal claim is therefore **always signed**, like the control API (Ed25519, ≤ 15 min, bound to the holder and session id), and verified by the worker on every connection. An unsigned or invalid `x-ps-preview-principal` is refused whatever its source. A signature stops forgery but not **replay**: the edge strips `Authorization`, so the worker sees no channel-bound proof. Each claim therefore also carries a single-use `nonce`, and the worker keeps a nonce-seen set for the claim's lifetime. The worker also binds the claim to the connection: a WebSocket may present exactly one claim, at upgrade, and that claim is valid only for that socket. A captured claim replayed on another connection, or reused after first presentation, is refused. G6a probe #2 adds capture/replay cases: the same claim on a second connection, and the same claim after the first socket closes. G6a probe #2 adds a local-caller case: from Chromium page script and from a second process in the browser Sprite, a forged header to `127.0.0.1:8080` must be refused, and the proxy must refuse loopback destinations.

Observation cut (R7): `HumanControlState = 'agent-control' | 'draining' | 'human-control' | 'hydrating'`. `reduceHumanControl({state, event, now})` is pure; the worker: on `enter-human` → cancels the in-flight CDP command, refuses new `/control/*` calls with `{deny:'human-control'}`, unsubscribes `Page.screencastFrame` for the agent channel, stops serving `browser_read`, and starts a fresh screencast subscription bound to the human WS only. The count of agent-visible events during `human-control` is a worker counter exposed at `/control/audit` and is the G6a exit metric. Trusted chrome (R8): the worker forwards `Page.frameNavigated` (top-level and child frames, with `securityOrigin`) to the web app over the server channel; PageSpace renders them in its own DOM above the iframe. Clipboard, recordings and a11y snapshots do not exist as agent surfaces in this design, so there is nothing else to cut.

Exit of human mode (R9): `capture` → **terminate the Chromium process** → `rm -rf` the login `--user-data-dir` → **relaunch Chromium** with a fresh `--user-data-dir` → hydrate a new context from the approved capture → state `agent-control`. *Amended 2026-09-16 (round 4):* `--user-data-dir` belongs to the Chromium process, not to a CDP `BrowserContext`. `Target.disposeBrowserContext` therefore cannot dispose the login profile, and deleting a live process's profile directory can leave open or recreated files and browser-global state behind. A process restart is the clean login-to-agent boundary R9 requires. (An off-the-record `Target.createBrowserContext` for login would avoid the restart, but it has no user-data-dir of its own and still shares process-global state, so it is not the boundary.) the Sprite is destroyed at session end (`stop` is already a delete, `sprites.ts` handle; never hibernate a browser Sprite).

### 3.4 Session capture (formats in §5)
Capture runs inside the worker as an *executor* against the login context: `Storage.getCookies` filtered by the pure `selectCaptureState({cookies, storage, allowedOrigins, auxiliaryOrigins, format})`, plus `localStorage`/IndexedDB via Playwright's `storageState({indexedDB: true})` when the account's format is `storage-state-v1` (Playwright ≥ 1.51 **[vendor]**). The result goes to the store adapter as kind `session` (frozen shape owner G1a; this spike adds no column) and is never returned to the model. Hydration is the inverse: `Storage.setCookies` / `addInitScript` into a fresh context.

### 3.5 Network confinement

*Amended 2026-09-15 (PR #2633 review).* The first draft let the Sprite DNS policy carry origin pinning. It cannot: a DNS rule for `example.com` admits **every scheme and every port** on that host, an origin is scheme + host + port, and **cookies are not port-scoped** — a session cookie captured for `https://example.com` is sent to `https://example.com:8443` alike, and a cookie without the `Secure` attribute is also sent to `http://example.com` (a `Secure` cookie is not sent over `http://`, but a login page's non-`Secure` cookies are, and the browser will happily *set* new ones there), so a second service on the same hostname or a plaintext listener is inside the pin. Top-level navigation checks do not cover subresources, `fetch`/XHR, form submissions or WebSockets. Confinement below the browser is therefore keyed on the **transport origin** (host + port + TLS-or-plaintext; `https:`/`wss:` are one unit because a non-intercepting proxy cannot tell them apart, per the round-4 note in R12), in three layers:

- **Egress proxy in the browser Sprite (the origin-level control):** Chromium starts with `--proxy-server=http://127.0.0.1:<port>`, `--disable-quic`, `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` and WebRTC otherwise off by enterprise policy because an HTTP proxy confines neither QUIC nor WebRTC UDP. The proxy flag points at a proxy the worker runs (an *executor*; the decision is the pure `restrictRequestOrigin({scheme, host, port, allowedOrigins, auxiliaryOrigins})`). Every browser-initiated connection reaches it — `CONNECT host:port` for `https:`/`wss:`, absolute-URI requests for `http:`/`ws:` — so the proxy sees host, port and **transport** (TLS `CONNECT` vs plaintext absolute-URI) for navigations, subresources, `fetch`/XHR, forms and WebSocket handshakes alike, and refuses anything not in the origin set (`https://example.com` allows `CONNECT example.com:443` and nothing else on that host). **What it cannot see:** inside a `CONNECT` tunnel the scheme is encrypted, so `https://example.com` and `wss://example.com` are indistinguishable (both `CONNECT example.com:443`), and the interception layer below does not see WebSocket handshakes. The v1 policy unit is therefore the **transport origin**: `https:`/`wss:` on a host:port are one unit and `http:`/`ws:` another, and `restrictRequestOrigin` normalizes `wss→https` and `ws→http` before matching. That still enforces what cookies care about (port, and secure vs plaintext transport). An account that must allow HTTPS but refuse WebSockets on the same origin would need TLS termination at the worker proxy, with a worker-generated CA trusted only by that Chromium profile. That is out of scope for v1 and requires its own [D-n], since it puts plaintext of every request in the worker process. `Network.webSocketCreated` is logged for observability, not as a control. Chromium must not be able to bypass it: `--proxy-bypass-list="<-loopback>"` removes the implicit localhost bypass, and the DNS layer below denies resolution of every hostname **outside** the pinned set. A request that somehow skips the proxy is therefore bounded to the pinned hostnames, on any scheme or port. That residual is exactly the gap the proxy closes, so the proxy is the control and DNS is only the backstop. Design, not yet probed — G6a probe 3.
- **Request interception in the worker (defence in depth, observability):** `Fetch.enable({patterns:[{urlPattern:'*', requestStage:'Request'}]})` on every context, with the same `restrictRequestOrigin` deciding `continueRequest` vs `failRequest(BlockedByClient)`. This covers HTTP(S) requests at all stages (navigation, subresource, `fetch`, form) and is where blocked destinations are logged for the auxiliary-origin approval UI; it does **not** see WebSocket handshakes, which is why it is not the control.
- **Sprite DNS policy (hostname backstop):** `updateNetworkPolicy(buildBrowserNetworkPolicy({allowedOrigins, auxiliaryOrigins}))` — a sibling of `buildSpriteNetworkPolicy` (`egress.ts:175-212`) in `'allowlist'` mode: internal-surface denies first, one `allow` per pinned host, `DENY_ALL` last, `{include:'defaults'}` deliberately absent. Sprites additionally block private IPs and raw IPs not resolved from an allowed domain **[vendor]**. Precedence is by specificity, not order (`egress.ts:62-68`), which suits per-host pins. The policy file persists and reloads live (`egress-lockdown.ts:4-9`), so `shouldApplyPolicy` and the lockdown token apply unchanged. **What DNS policy gives:** no process in the Sprite — Chromium, the worker, or anything else — can resolve a hostname outside the set, which bounds the proxy's own upstream reach and closes the direct-resolution bypass. **What it does not give:** scheme, port, or path; any distinction between `https://example.com` and `http://example.com:8080`; and nothing at all for an origin the account legitimately pins whose hostname also serves something else.
- **In `navigate()`:** reuse `isAllowedFetchTarget` (`web-fetch-ssrf.ts:163-190`: HTTPS only, literal-encoding aware) and add the pure `restrictFrameOrigin`. Redirects are followed by the browser, so this check is user-facing hygiene (a clear error before the navigation starts), not the boundary; the boundary is the proxy above.
- **Egress IP:** browser Sprites must carry the dedicated `SANDBOX_EGRESS_IP_TAG` (`egress-ip.ts:33-53`); a browser logging into third-party sites from the shared production NAT IP is a stronger blocklisting hazard than a shell (§8, G2).
- **Auxiliary origins:** SSO IdPs and CDNs are real. The human approves observed destinations, and approvals are stored on the account as `auxiliaryOrigins`. *Amended 2026-09-16 (round 4): admission happens **before** login completes, not only at capture time.* When the egress proxy refuses a destination during human-control login, the worker emits a typed `origin_refused {origin, frame}` event to the live-view UI. The request stays **denied**; it is not held or queued. If the human approves, the approval goes to the **server-side provisioner**. The worker cannot call `updateNetworkPolicy` itself: that is a Sprites control-plane operation under the org-wide `SPRITES_API_TOKEN`, which stays server-side, and putting it in the worker would hand the worker control of every Sprite. The provisioner records the approval, applies the updated Sprite DNS policy, and acknowledges completion to the worker over the relay's signed control channel. Only after that acknowledgement does the worker enable the matching proxy rule, and only then does the human retry the step. Until approval completes, the IdP or CDN request stays refused. Capture (R10) includes only origins approved this way. Not adding this makes half of enterprise logins impossible; adding it silently would be origin-pin erosion.

### 3.6 Cost and lifecycle (list price, **[vendor]** fly.io/pricing; our formula **[repo]** `machine-pricing.ts:80-87`)
| Shape | Compute/hr active | Storage (5 GB hot) | Idle | Charged at 1.5× floor (`MACHINE_MARKUP_FLOOR_BPS`) |
|---|---|---|---|---|
| 2 vCPU / 2 GB (`SANDBOX_RESOURCE_CAPS`, `execution-policy.ts:58-62`) | 2×$0.07 + 2×$0.04375 = **$0.2275** | $0.0034/hr ≈ $2.5/mo if kept | $0 compute (hibernated), storage still billed | **≈ $0.34/hr** |
| 1 vCPU / 1 GB (probe whether Chromium fits) | $0.11375 | same | same | ≈ $0.17/hr |

Today's billing assumes `{1 vCPU, 0.25 GB}` (`credit-pricing.ts:336-337`), i.e. **$0.081/hr** — a browser Sprite billed that way under-recovers ~3×. R14 makes the browser holder pass its real shape to `MACHINE_ASSUMED_*`. Cold start: create → `status: 'cold'` immediately (2026-08 spike §1); wake from cold 1–2 s, from warm 100–500 ms **[vendor]**; Chromium launch adds ~1–3 s (UNVERIFIED in a Sprite, probe #1 measures it). Per-account profile persistence across reclaim: **deliberately none** — R3/R9; the durable object is the capture in Infisical, and a fresh Sprite + fresh context hydrates from it in seconds. Quota: browser sessions count against the owner's `CONCURRENCY_LIMITS` (`quota.ts:47-54`) and the `canRunCode` / `decideFullEgressEnablement` gates (`containment.ts:162-171`) exactly like a sandbox, so a free-tier user cannot open more browser VMs than shells.

### 3a. Probe #1 result (2026-11-28) — PASS

Run once against the production Sprites org with one throwaway Sprite (`createSprite`, 2 vCPU / 2048 MB; deleted in `finally`), driven through `@fly/sprites` `execFile('bash', ['-lc', …])`:

- **Environment:** Node v24.22.1, `apt-get` and `npx` present, running as uid 1001 (not root).
- **Install:** `npm i playwright-core@1.49` plus `npx playwright@1.49 install --with-deps chromium` completed. It takes about 60 s, which outlived the SDK exec's WebSocket keepalive (the exec reported `WebSocket keepalive timeout` while the install finished in the VM). A per-session install is therefore too slow and too fragile for the hot path: the worker bootstrap must not install Chromium on every provision.
- **Launch:** headless Chromium 131.0.6778.33 (`--no-sandbox`) launched in **297 ms**. It opened `https://example.com` (title "Example Domain"), took an 87 KB PNG screenshot, and returned a CDP `Page.screencastFrame` (24.8 KB base64 JPEG).
- **Verdict:** the zygote/Firecracker concern above does not reproduce on the current Sprite kernel. Option 1 stays the recommendation.
- **Hand-off to the deploy step:** ship Chromium and the worker as a prebuilt bundle fetched at bootstrap (or keep a warm pool), instead of running `playwright install` at provision.

### 3b. Probes #3–#6 (2026-11-29) and the revision: a Sprite per agent, not per session

Probe #1 left the install cost open. Four more throwaway-Sprite runs against the production org settled it, and changed the lifecycle in §3.6:

- **#3, install once + checkpoint restore.** A detached install (`nohup`, polled every 10 s, so no exec outlives the keepalive) of Chromium with its system libraries took **52 s** and 863 MB. A second Chromium launch on the same Sprite took **307 ms**. Restoring a checkpoint taken before a session did **not** remove the profile that session wrote, and a second restore took 114 s. Checkpoint restore is not a wipe, so R3 still forbids checkpoints on browser Sprites, and they are not the reuse mechanism either.
- **#4, service semantics.** A Sprite service that exits 0 is restarted (four restarts in 12 s). `deleteService` delivers SIGTERM. `getSprite` rejects ("sprite not found") for a missing name.
- **#5, Playwright 1.60 on the Sprite OS.** Sprites run Ubuntu 26.04, for which Playwright 1.60 has no dependency table (`Cannot install dependencies for ubuntu26.04-x64`). Installing with `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64` works (75 s), and the downloaded browser then launches with no override.
- **#6, end to end through the real adapter and session client** (`createSpritesBrowserSubstrate` + `createBrowserSessionClient`, a real Ed25519 control key):
  - first session of a new agent: about 60 s (install), then navigate in 1–4 s;
  - next session on the kept Sprite: navigate in 5.5–8.4 s;
  - after 90 s idle (Sprite `warm`): 12.5 s;
  - a session past the agent's slot limit: refused, without taking over the live one;
  - after a session ends: no profile directory and no Chromium process left (the first run found one profile left behind, so `destroy` now kills any leftover browser and wipes the profile directory itself);
  - a worker that expired itself and was restarted by the platform stays silent and holds no browser;
  - rerun on the lease design: first session 65–71 s, later ones 2.9–4.8 s, the heartbeat resetting on each instruction, an orphaned session emptied by another instance's reaper, and no lease, profile or Chromium left after each session.

- **#7, the edge and sleep.**
  - The Sprites edge strips `Authorization` before proxying, so the org token never reaches the VM.
  - A Sprite with no traffic went `warm` after about 60 s and `cold` by 120 s. Its processes were frozen and later resumed, not restarted. A worker's own idle timer therefore does not fire while its Sprite sleeps.

**Revised lifecycle (supersedes the "destroyed after the session" line of §3.6):**

- Each (tenant, owner, agent) keeps up to three Sprites (`bwm-<machine>-<slot>`, one per concurrent conversation). The machine id omits the conversation, so one agent's conversations reuse its installed browser. A different agent or owner is always a different machine.
- **The slot lease.** Ownership of a slot is a lease file in the Sprite, `own <session> <ms>` or `drain <session> <ms>`. It changes only by compare-and-set under `flock`:
  - only the lease holder installs, evicts, starts or stops a worker;
  - of two web instances racing for a slot, exactly one wins;
  - `destroy` empties only a slot whose lease is still its session's.
- **When a slot can be claimed.** A slot held by another session can be claimed only once that session is over: its worker ended itself, or 12 minutes have passed with no instruction and no new lease.
  - Quiet time comes from a heartbeat file the worker touches on every instruction, read on the Sprite's own clock. It is never measured from when the slot was claimed, and never from the worker's own idle clock, which a platform restart resets.
  - A failed health check never hands a live session's browser to someone else, however long the session has run.
  - The ended marker names its session, and only counts for the session that holds the lease.
  - A slot that cannot be read is left alone.
- The browser is installed once per Sprite, under a directory named by the worker bundle's digest and the install recipe. The install is detached and runs behind its own lock.
- **A fresh worker and profile per session:**
  - the service command wipes the profile root before the worker starts;
  - a claim, a failed claim and `destroy` all delete the service, kill any leftover Chromium and wipe the profile root;
  - the Sprite is kept, sleeps when idle and bills only its disk (about 1 GB).
- **Workers that end themselves.** A worker that ends itself for idleness writes an "ended" marker. The platform's restart then idles instead of starting a browser for an abandoned session.
- **The reaper.** Because a web process forgets its sessions on restart or deploy, and a sleeping Sprite's worker cannot time out, web sweeps every 10 minutes. It empties any slot whose session is over, and checks sleeping Sprites too, because that is where an orphaned profile would sit. Probe #6, rerun on this design, confirmed reaping from a second instance.
- R3 and R15 still hold for the thing they protect, the profile. Only the installed browser outlives a session.

Residuals:

- Browser Sprites of a deleted agent are not yet removed.
- Their disk is not metered to the owner.
- The first browser use by a new agent waits for the install: 52 s to 280 s observed, against a 5-minute chat request. An install cut off by the request keeps running, and the next call finds it ready or under way.

## 4. Option 2 — Browserbase (+ 1Password Agentic Autofill) for cloud

### 4.1 Isolation
Strong at the VM layer: "Each browser runs in a dedicated VM … in an isolated subnet with strict firewalls" **[vendor]**; SOC 2 Type II, BAA available, regions `us-west-2` (default) `us-east-1` `eu-central-1` `ap-southeast-1` **[vendor]**. A sandbox process cannot reach the profile (it is on Browserbase's VM). The CDP endpoint, however, is a public `wss://connect.browserbase.com/v1/sessions/<id>?apiKey=<key>` **[3P]** — *whoever holds the URL holds the browser*. The mechanism that keeps it from the sandbox is the same as Option 1's: the API key lives only in the server-side executor, never in `buildSandboxEnv`. Browserbase's own page does not document connect-URL access control or connection limits (UNVERIFIED), so we must assume a leaked URL is a leaked session.

### 4.2 Live view and observation cut
`sessions.debug(id)` returns `debuggerFullscreenUrl` / `debuggerUrl` (+ `wsUrl`), iframe-embeddable; read-only via `pointer-events: none`, read/write via `sandbox="allow-same-origin allow-scripts"`; a `browserbase-disconnected` postMessage on end **[vendor]**. **Auth on that URL, its expiry, mid-session revocation and whether the automation CDP connection is cut when a human takes control are all undocumented — UNVERIFIED.** So the pane would be Browserbase's origin inside our iframe (R8 still satisfied by our chrome, but frame URLs would have to come from our CDP client, i.e. we must *stay connected* to observe the address bar — contradicting the observation cut). Recording is **on by default** and would record the login (`recordSession: false` mandatory; Live View survives that) **[vendor]**. Observation cut therefore = our executor disconnects CDP entirely during human mode, and the trusted URL display is unavailable during exactly the phase that needs it. This is the decisive functional gap against R8.

### 4.3 1Password: what "human-approved, per-session, no standing access" really means
Two different things share the name **[vendor]**:
1. **SDK quickstart** (`@1password/sdk`, `OP_SERVICE_ACCOUNT_TOKEN`, `client.secrets.resolve("op://…")` → plaintext → `stagehand.act(\`Type in the username: ${username}\`)`): no human approval, plaintext in our process and in an LLM instruction. Violates invariant 1 outright.
2. **Secure Agentic Autofill**: per-fill approval from the user's 1Password desktop/mobile app; item sent encrypted over a Noise-framework channel to a headless 1Password extension in the remote browser, which injects "only the minimum required credential data"; "Raw credentials never enter the LLM context". The phrase "no standing access" does not appear; the equivalent is "Any request made for credentials must be approved by a human by default". **Availability: Early Access, inside Browserbase Director (no-code agent) only; pairing partner is validated as `director.ai`; no developer API or SDK is documented.** Business accounts need an admin policy switch.
Conclusion: (2) is the right *shape* (it is G6c's fill model, vault-side), but it is not callable from our executor today, and (1) is disqualified. Neither answers G6b (sessions), which is the epic's first browser deliverable.

### 4.4 Session state: export/import
Contexts persist "Cookies, localStorage, IndexedDB, Session Storage, Service Workers, Web Data, Browser preferences", are "uniquely encrypted at rest", and are used by id (`context: {id, persist: true}`) **[vendor]**. No export/import endpoint is documented (absence verified on the contexts and create-session pages; exhaustive-API absence UNVERIFIED). Under the custody rule a persisted context **is a credential plane we do not control** (post-MFA cookies at rest, no per-tenant identity, no audit-before-use). So contexts are **off**; capture happens through our CDP client into Infisical exactly as in §3.4, and hydration into a fresh Browserbase session via `connectOverCDP` + `storageState`. That works, but it means Option 2 buys only the VM and the pixels.

### 4.5 Network confinement
`browserSettings.allowedDomains` (domain-based, not full-URL — the same hostname-not-origin gap as §3.5, so scheme and port are not enforced by it) and proxy rules with `"type":"none"` exclusions **[vendor]** map to `allowedOrigins`/`auxiliaryOrigins`; origin-level enforcement would have to ride Browserbase's proxy rules or our own request interception. Their built-in proxies refuse banking, government, webmail and similar categories **[vendor]** — relevant if a user's target is one of them. Our `egress.ts` internal-surface deny list is irrelevant (their network), and `web-fetch-ssrf.ts` still guards `navigate()`.

### 4.6 Cost **[vendor]** browserbase.com/pricing
| Plan | Monthly | Included | Overage | Concurrency | Session max | Keep-alive |
|---|---|---|---|---|---|---|
| Free | $0 | 1 browser-hr | — | 3 | 15 min | no |
| Developer | $20 | 100 hrs | $0.12/browser-hr | 25 | 6 h | paid plans only |
| Startup | $99 | 500 hrs | $0.10/browser-hr | 100 | 6 h | yes |

Proxies $10–12/GB (1 MB minimum per session). Idle disconnected sessions terminate within ~5 min without keep-alive. Per active hour Browserbase is **~2–3× cheaper than a 2 vCPU Sprite** ($0.10–0.12 vs $0.2275 list), but adds a fixed monthly line, a DPA, a vendor in Λ12, and no path to onprem/tenant. Onprem: impossible (managed-only; BYOC not offered by the vendor, UNVERIFIED beyond a third-party statement) → the onprem path is Option 1 or 3.

## 5. Session capture formats ("a cookie jar is not a universal session")

Supported formats are declared on the account at capture time; the pure `classifySessionDependencies({cookies, storageKeys, observedApis})` picks one or refuses (R11).

| Format tag | Contents | Hydrates into | Covers |
|---|---|---|---|
| `cookie-jar-v1` | cookies for allowed + auxiliary origins (name, value, domain, path, expires, secure, httpOnly, sameSite) | `Storage.setCookies` | classic server-session sites |
| `storage-state-v1` | cookie-jar-v1 + `localStorage` + IndexedDB per origin (Playwright `storageState({indexedDB:true})`, ≥ 1.51 **[vendor]**) | `storageState` on a fresh context | SPA / OIDC-in-browser sites that keep tokens in web storage |
| *unsupported* → `human-relogin` | device-bound keys (WebAuthn/passkeys, Chrome Device Bound Session Credentials), service-worker state, client certificates, HTTP-cache-dependent sessions, OS keychain items | nothing; every run starts in human-control mode | evolving; Google accounts with DBSC are the first known case (UNVERIFIED which accounts today) |

Never stored: whole `user-data-dir`, HTTP cache, history, extension state, anything outside the origin set. Capture and hydration are executors; selection and filtering are pure and table-tested (lookalike origins, parent-domain cookies, `Partitioned` cookies, expired entries).

## 6. Option 3 — a browser service in the tenant compose (onprem path, not costed)

`infrastructure/docker-compose.tenant.yml` has an `internal` bridge network with `internal: true` (no egress) and a `traefik` external network; only `web` and `realtime` join both; services reach each other by compose name (`http://processor:3003`) **[repo]** `:298-303, :199, :285`. A `browser` service (`ghcr.io/steel-dev/steel-browser`, Apache 2.0 **[vendor]**; or plain Chromium + our worker image, which keeps one worker codebase across Options 1 and 3) is added on `internal` (for the relay from `realtime`/`web`) **and** `browser_proxy` (to reach its forward proxy; see below), `expose: 8080`, memory limit, `read_only` + `tmpfs` like `processor` (`:120-178`). Because `internal` has no egress, the proxy sits on a **two-network boundary**. `browser_proxy` (`internal: true`) is joined only by `browser` and a tiny allowlisting forward proxy (squid/tinyproxy). The allowlist is **per session, never shared**. Option 3 runs one browser + proxy pair per concurrent session, each proxy loaded with that session's `allowedOrigins`, or else a single proxy that selects rules by a per-session proxy credential bound to the session's browser context. A proxy-wide allowlist rewritten for each new session would either cut off the running session or, if kept as a union, let one account's session reach another account's origins, which violates R12. Until one of those two shapes is built, Option 3 is **not origin-confined**. `browser_egress` (not internal) is joined **only by the proxy**. The browser container is never on an egress-capable network, so the proxy is its sole route off-host. Joining `browser` to `browser_egress` would let traffic bypass the allowlist and violate R12; Chromium runs with `--proxy-server` and `--proxy-bypass-list=<-loopback>`. Isolation: separate container, no shared volume with `web`; CDP on a pipe inside the container; the sandbox in onprem (local substrate) has no route to `browser` because the sandbox is not on `internal`. Live view: the same relay code path with a `browser` holder. The holder's upstream is a **pair-specific endpoint** recorded on the holder row when its browser + proxy pair is provisioned, for example `http://browser-<pairId>:8080`, and resolved per request from the authenticated holder. It is never the shared service name `http://browser:8080`, which carries no pair identity and could route one session's preview or control traffic to another session's browser. A single-browser deployment without per-session pairs is not safe for concurrent sessions — `assertTrustedPreviewUpstream` (`preview-proxy-policy.ts:76-91`) needs a substrate-aware branch, which is the one relay change Option 3 forces. Not costed (D-21: onprem not a priority); Λ11 applies in full — the operator sees everything.

## 7. Scoring (RTC ⚖️)

Weights reflect the epic: custody and observation cut are load-bearing; cost is a tiebreaker. 0–5 per cell.

| Criterion (weight) | 1 · Sprite per session | 2 · Browserbase (no contexts) | 2′ · Browserbase + contexts + 1Password | 3 · tenant compose |
|---|---|---|---|---|
| Profile/CDP/cookies unreachable from sandbox (3) | 5 — separate VM, pipe CDP, URL needs org token | 4 — separate VM, but CDP is a bearer URL | 4 | 4 |
| Observation cut we control end-to-end (3) | 5 — state machine in our worker | 2 — we disconnect, lose verified URL display | 2 | 5 |
| Custody rule: no vendor plane holding sessions (3) | 5 | 4 — recording must be off; nothing at rest | **0** — contexts are a second plane, no export | 5 |
| Live pane reuse of existing relay (2) | 5 — new holder kind only | 2 — their iframe origin | 2 | 4 — upstream assertion branch |
| Session capture per §5 (2) | 5 | 4 — via our CDP client | 1 — reference-by-id only | 5 |
| Network confinement below the browser (2) | 5 — worker egress proxy at transport-origin granularity (https/wss one unit); DNS policy + private IPs blocked as backstop | 4 — allowedDomains | 4 | 4 — proxy allowlist |
| Empirical risk (2) | **2** — Chromium in Firecracker unverified | 5 | 5 | 4 |
| Marginal cost / vendor surface (1) | 3 — $0.23–0.34/hr, no new vendor | 4 — $0.10–0.12/hr + $20–99/mo + DPA | 3 | 5 (onprem only) |
| Onprem / tenant path (1) | 4 — tenant yes (Sprites), onprem via 3 | 0 | 0 | 5 |
| **Weighted total (/95)** | **86** | 64 | 45 | 86 (onprem only) |

Self-critique 🪞: the only cell that could flip the answer is Option 1's empirical risk. If probe #1 fails, Option 2 (no contexts, no 1Password, recording off, our capture) scores 64 and is still acceptable for cloud; the trusted-URL gap in R8 would then be met by keeping a *read-only* second CDP observer that reports only `frameNavigated` and no pixels — a narrower observation than "none", which must be stated in the threat model as an accepted deviation with a [D-n]. Option 2′ (what the brief literally names) is disqualified by the custody rule regardless of price.

## 8. Mapping onto the enablement gates (`FULL-EGRESS-ENABLEMENT.md:19-71`)

| Gate | For the browser Sprite | Action for G6a |
|---|---|---|
| **G1 Containment** (`:28-50`) — `_api.internal:4280`, `6pn-peer`, `169.254.169.254` + decimal/hex, `flycast`, `tigris` unreachable | Same VM class, so the 2026-06-30 result should hold, but *a browser is a new probe vehicle*: `navigate()` to each target must fail, not only `curl`. Add two targets: the agent Sprite's URL from the browser Sprite, and the browser Sprite's URL from the agent Sprite (expect 302/refused). Feed through `parseContainmentProbe` → `assessContainment` (`containment.ts:96-145`); `HTTP_RESPONSE_RE` already treats any HTTP answer as a breach. | probes #2–#3; `SANDBOX_CONTAINMENT_VERIFIED` stays the single flag |
| **G2 Egress IP** (`:51-59`) | Browser traffic to third-party login pages from the shared NAT is the worst case the note warns about; `resolveEgressIpTag` reports `dedicated:false` today. | browser Sprites require `dedicated:true` or refuse to provision (stricter than shells) |
| **G3 Outbound throttle** (`:60-64`) | `outboundThrottleDecision` has **no production caller** (repo grep). A browser moves far more bytes than a shell. | wire the decision at the worker's `Network.*` accounting or accept in writing with a decision id before G6a closes |
| **G4 Read-side host-memory bound** (`:65-71`) | Screenshots and a11y snapshots are the browser's "whole file reads". | bound frame size / snapshot node count in the worker before returning to the executor |
| Enablement decision `decideFullEgressEnablement` (`containment.ts:162-171`) + `canRunCode` | A browser session is a billable machine wake. | the `browser` holder goes through the same gate and quota as sessions (R14/R15) |

## 9. What this spike is NOT, and what it hands to G6a

Not product code, not a shape change: the account schema, grant shape and store interface stay G1a's (Control Board §1). It does not ask for a new [D-n]; the fallback in §7 would. It does not verify Chromium in a Sprite, inter-Sprite reachability, or Browserbase live-URL auth — those are the first probes of G6a, in order:
1. Chromium (Playwright build) boots and screencasts in a 2 vCPU / 2 GB Sprite; measure launch time and RSS. **Go/no-go for Option 1.**
2. From an agent Sprite: `curl https://<browser-sprite>.sprites.app` → expect 302 to SSO; `curl http://<browser-sprite-private-ip>:8080` → expect unreachable. Feed to `assessContainment`.
3. `updateNetworkPolicy` with a two-host allowlist **and** the worker egress proxy with a transport-origin allowlist (§3.5); `navigate()` to a third host → refused at the worker egress proxy (with `--proxy-server` Chromium does not resolve names locally, so expect `ERR_TUNNEL_CONNECTION_FAILED` for `https:`, or the proxy's typed refusal for `http:`), and separately a direct `getaddrinfo` of that host from a non-proxied process in the Sprite → DNS `REFUSED`; a page-initiated `fetch()`, `<img>`, form POST and `new WebSocket()` to an *allowed* host on a non-listed port or over `http:`/`ws:` → refused at the proxy (and `wss:` to the allowed host:443 recorded as **admitted**, confirming the transport-origin unit) (`ERR_TUNNEL_CONNECTION_FAILED` / `ERR_PROXY_CONNECTION_FAILED`), and `<-loopback>` confirmed to remove the proxy bypass. Plus: a page `RTCPeerConnection` with a public STUN/TURN server gathers no non-proxied UDP candidates, and an HTTP/3 (QUIC) request to an allowed host is observed to go through the proxy over TCP, with no direct UDP 443.
4. Human-control blackout: agent event counter = 0 across a scripted 60 s human session (G6a exit metric).

**One line for D-19:** Option 1 — a per-session browser Sprite with the worker inside it, reached only through the preview relay under a `browser` holder, origin-pinned by transport origin (TLS-or-plaintext + host + port; `https:`/`wss:` one unit, R12) at a worker-run egress proxy with DNS policy as backstop, never checkpointed, destroyed after capture; Browserbase without contexts or 1Password is the fallback if Chromium will not boot in a Sprite; `steel-browser` in the tenant compose is the onprem path.

## Sources
Repo (this checkout): `packages/lib/src/services/sandbox/{egress,egress-lockdown,egress-ip,containment,quota,outbound-throttle,sandbox-billing,sandbox-env}.ts`, `preview/{preview-relay,preview-host,preview-ws-tunnel,preview-forward-gate,preview-proxy-policy,preview-access,preview-grant,dev-preview-core,dev-preview-grants-store}.ts`, `sandbox-client/sprites.ts`, `apps/web/src/middleware.ts`, `apps/web/src/lib/ai/tools/web-fetch-ssrf.ts`, `packages/lib/src/security/url-validator.ts`, `packages/lib/src/billing/credit-pricing.ts`, `packages/lib/src/monitoring/machine-pricing.ts`, `infrastructure/docker-compose.tenant.yml`, `docs/spikes/2026-08-dev-preview-sprite-services-spike.md`, `@fly/sprites@0.0.1-rc37` type declarations.
Vendor: fly.io/pricing · docs.sprites.dev/concepts/{lifecycle,checkpoints,networking,services} · sprites.dev/api/sprites/proxy · browserbase.com/pricing · docs.browserbase.com/{features/contexts,features/session-recording,guides/security,reference/api/create-a-session,platform/browser/observability/session-live-view,platform/browser/getting-started/using-browser-session,integrations/1password/quickstart} · 1password.dev/agentic-autofill · 1password.com/blog/closing-the-credential-risk-gap-for-browser-use-ai-agents · docs.steel.dev/overview/{pricinglimits,sessions-api/human-in-the-loop,profiles-api/overview} · github.com/steel-dev/steel-browser · browser-use.com/posts/web-agent-authentication · playwright.dev/docs/auth · github.com/microsoft/playwright/releases/tag/v1.51.0 · developer.chrome.com/blog/remote-debugging-port.
Third-party: helgesver.re (headless-browser-scraping-sprites-lightpanda, 2026-01) · github.com/managoat/fountain/issues/1633 · agent-browser.dev/cdp-mode · ai.notte.cc (browserbase-vs-browserless).
