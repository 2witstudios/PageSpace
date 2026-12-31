# Infrastructure Upgrade Notes

Operator-facing notes for upgrading **existing** tenant/self-host deployments.
Each section lists the manual steps a live deployment needs before pulling the
new compose stack. Fresh deployments provisioned with
`scripts/generate-tenant-env.sh` need none of this — the generator already
emits everything below. It copies `SENTRY_DSN` from its own environment, so if
that is not set there, fill it in afterwards.

> ⚠️ **NEVER re-run `generate-tenant-env.sh` on a live deployment.** It
> regenerates ALL secrets — including `ENCRYPTION_KEY`, which makes every
> field-level-encrypted row in your existing database permanently unreadable,
> and `POSTGRES_PASSWORD`, which locks the stack out of its own data volume.
> It is a provisioning tool for new tenants only. Upgrades are always
> append-only edits to the existing `.env`.

## Upgrading a tenant stack with one command

`tenant-stack.sh upgrade <slug> --image-tag <tag>` and the control plane's
`POST /api/tenants/<slug>/upgrade` do the same thing: pull the images, run the
migrations, then recreate the processor, web, realtime and cron.

- **If a migration fails, no service is recreated.** What was running keeps
  running, and what was stopped stays stopped: the message names the services that do not run. Migrations before the failed one stay applied. Fix the cause and run
  the same command again. The control plane records an `upgrade_failed` event
  naming the step and error code (`GET /api/tenants/<slug>`). It leaves out the rest,
  which can hold personal data; run the `migrate` service by hand to see it.
- **Two migration runs on one database take turns.** The second waits for the first, says so in its
  output, and then finds the migrations applied. After 10 minutes it gives up with
  `Gave up waiting for the migration lock "pagespace-migrations"`, and that step changes nothing. A run that
  is killed frees the lock within seconds, and one whose machine vanished within about a minute. Both runs need a
  `migrate` image from this release or later.
- **Do not run `tenant-stack.sh upgrade` beside a control plane upgrade with another tag.** The control
  plane answers 409 to a second upgrade of its own, but cannot see the script. The migrations take
  turns, but each run then recreates the services with its own tag, and the last one wins.
- **It refuses a stack that still has migration `0256` pending,** because `0256`
  deletes the old session layout. Follow "Minimum upgrade path"
  (`0255` → `0256`) below, by hand.
- **Afterwards, set `IMAGE_TAG=<tag>` in the tenant's `.env`.** The tag you pass
  is used once. A later `docker compose up` or `tenant-stack.sh up` reads `.env`,
  and an older tag there would start old code on the migrated database.
- It leaves the database containers as they are, even if the new compose file
  changes them. The next `up` applies that.
- **If migration `0411` stops on missing Home drives,** the upgrade creates them
  and migrates again by itself; see
  [Every agent session has a drive](#2026-12--every-agent-session-has-a-drive-imx-50-migration-0411).
- **Every existing account gets its Imago agent,** at the end of the migrations and before web starts.
  The upgrade stops there and says why if `ENCRYPTION_KEY` does not reach the script, the database is the
  problem, or every one of several accounts fails and nobody has a working Imago agent yet. If accounts fail
  for any other reason, it finishes with an `Imago backfill warning` naming them; the control plane keeps that
  warning in its `upgraded` event (`GET /api/tenants/<slug>`). Running it again is safe; see
  [Home drives and Imago agents](#home-drives-and-imago-agents-for-existing-users-img-43).
- **This release moves chats onto the Imago page:** it stops the app before it migrates, if there are chats to
  move, and starts the new one after. Read
  [Chats move onto the Imago page](#chats-move-onto-the-imago-page) first.
- The control plane upgrades only an `active` tenant. Resume a suspended one first.
- Neither runs the other manual steps below. Do those first, starting with the
  new `docker-compose.tenant.yml`. Where a release has a step between migrating
  and starting web, upgrade by hand.

## Chats move onto the Imago page

This release no longer has assistant chats without a page. Its `migrate` moves those chats onto each person's Imago page
first, and from then on the database takes no chat without one.

**Before you upgrade**

- Take a backup, and choose a quiet hour. The backup must have finished before you start: `migrate` needs the tables it reads.
- Update the Compose file to this release. With an older one, the upgrade of a tenant stops before it stops the app. On
  self-host `migrate` stops with `Moving chats stopped:` and changes nothing.
- Nobody may chat meanwhile. `tenant-stack.sh upgrade` and the control plane stop the app by themselves. Self-host:

  ```bash
  docker compose build
  docker compose stop web realtime processor cron admin
  docker compose run --rm migrate && docker compose up -d
  ```

  Not `docker compose up -d --build`: it can replace the old containers before `migrate` has succeeded, and then there is
  nothing to go back to. Don't remove images or containers (`prune`, `down`) before the new version runs.

- **Without our Compose files,** `bun run db:migrate` stops with `Moving chats stopped:` while a chat is left. Stop the app,
  then run this from the root of that release's source, with the `DATABASE_URL` and `ENCRYPTION_KEY` the app uses:

  ```bash
  bun install && bunx turbo run build --filter=@pagespace/lib
  MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate
  ```

- A reply that was running when the app stopped holds the move for two minutes. One that had run for an hour or more can hold
  it for up to two hours after it began.

**If it stops with `Moving chats stopped:`**

The reason follows on the same line. If a migration stopped, the whole text of its SQL is printed first, and the reason
once more near the end of the output. Each chat is moved whole or not at all, and what was moved stays moved. To see which
chat or account is the cause, run it by hand; the lines name them by id:

```bash
docker compose run --rm migrate          # tenant: with its usual -p, -f and --env-file
```

- `replying`, `recent`, `wakeup_firing` or `locked`: the chat is in use. Check that the app is stopped, wait, run it again.
- `failed` with a user: that person's Home drive or Imago page could not be made. Run
  `docker compose run --rm migrate bun scripts/backfill-imago-agents.ts`, which says why.
- `ENCRYPTION_KEY`: it does not reach the `migrate` service, or is too short.
- `the tables of the chats are in use` (migration `0422`): a backup is still running, or the app is. Nothing of that migration
  was applied. Wait until the backup has finished, or stop the app, and run it again.
- `... chat(s) are on no page` (migration `0422`): a chat was written after the move, or the move did not run. Check that the
  app is stopped, and run it again.
- `would have changed`, or `fewer chats or messages than before`: don't run it again yet. Report it, and compare with your backup.

**To go back to the version from before** while it is stopped, start its containers, which are still there. First check both:

- If an earlier run already recreated a service, don't go back this way: run the upgrade again.
- **Once chats were moved, never start a version from before "Deleted chats stay out of lists":** it would show deleted chats
  again, and going back to it needs the backup. The version is new enough if its image tag `sha-<commit>` is commit
  `60e69b501` or a later one. Without such a tag, go by the day it was built: 26 December 2026 or later. Both are in

  ```bash
  docker inspect -f '{{.Config.Image}}' <web container>
  docker image inspect -f '{{.Created}}' $(docker inspect -f '{{.Image}}' <web container>)
  ```

```bash
docker start $(docker compose ps -aq cron web realtime processor admin)   # tenant: without admin, with its usual -p, -f and --env-file
```

Chats that were moved already open there on the Imago page. Once the new version runs, or migration `0422` is applied, going back needs the backup.

## 2026-12 — Uploads use their own storage key

Browsers and other clients upload straight to storage with a signed URL. Those URLs are now signed with a storage key
of their own, which can do nothing but add files to `uploads/staging/`. **Until it is set, a production web app refuses
file uploads** and says so in its log at start. Everything else keeps working.
New installs need this too: the generated `.env` holds no storage keys.

1. Create a key whose only policy is this one, with your bucket's name. Turn off any rights your provider adds by default.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["s3:PutObject"], "Resource": ["arn:aws:s3:::YOUR_BUCKET/uploads/staging/*"] }
     ]
   }
   ```

   On MinIO, with that policy saved as `uploads.json`:

   ```bash
   mc admin user add myminio pagespace-uploads '<a new secret>'
   mc admin policy create myminio pagespace-uploads uploads.json
   mc admin policy attach myminio pagespace-uploads --user pagespace-uploads
   ```

2. Give it to the web app only, then restart it:

   ```bash
   UPLOAD_SIGNING_ACCESS_KEY_ID=...
   UPLOAD_SIGNING_SECRET_ACCESS_KEY=...
   ```

If your storage can't limit a key, `UPLOAD_SIGNING_ALLOW_SHARED_KEY=true` signs uploads with the app's own key, as before.
Use it only where you trust everyone who can sign in.

## 2026-12 — Due-date triggers on tasks now run

- The cron image calls `POST /api/cron/task-triggers` every minute. Pull the new `pagespace-cron` image with the rest;
  there is nothing to set.
- **These runs use AI credits, or your own model.** A trigger whose due date passed more than 24 hours ago starts no
  agent: it is switched off and says why. One that came due in the last 24 hours runs right after the upgrade.
- If you schedule jobs yourself instead of running the `cron` service, add `POST /api/cron/task-triggers` (signed like the
  other cron calls) once a minute.

## 2026-12 — Profile text moves into the memory pages: run the backfill once

Personalization (About You, Communication, Rules) lives in pages in each person's Home drive. Text saved before those
pages existed moves into them when its owner signs in or opens the personalization settings. A script does it for
everyone else. **Run it once on this release, before you upgrade to a later one:** a later release may drop the old
columns.

Run it after `migrate`, which gives every account the Home drive the pages belong in. Services can keep running.

Self-host:

```bash
docker compose run --rm migrate bun scripts/backfill-memory-pages.ts --dry-run
docker compose run --rm migrate bun scripts/backfill-memory-pages.ts
```

Tenant stack:

```bash
TENANT="docker compose -p ps-<slug> -f docker-compose.tenant.yml --env-file /data/tenants/<slug>/.env"
$TENANT run --rm migrate bun scripts/backfill-memory-pages.ts
```

The last line of the output must say `0 failed`. It is safe to repeat. A second run
scans nobody. A page that is already in use is not changed: the old text goes into a page `Earlier profile text` beside
it, which its owner can read and delete.

## 2026-12 — Web Google/Apple sign-in: keep sign-in and redirect on one host

- The address people sign in on (`WEB_APP_URL`) and the Google/Apple OAuth redirect address (`GOOGLE_OAUTH_REDIRECT_URI`, `APPLE_REDIRECT_URI`) must be on the same host, or a web Google/Apple sign-in can't complete.

## 2026-12 — PageSpace opens at `/d`, and `IMAGO_ENABLED` does nothing (IMX-4.1, IMX-4.2)

PageSpace's pages move from `/imago/…` to the root: home is `/d`, a drive is `/d/<drive>`, and
`/account`, `/dm`, `/orgs`, `/notifications`, `/c` and `/p` sit beside it. Every `/imago`,
`/dashboard` and `/settings` address, bookmarks and links in old emails included, redirects to its
new one. There is no migration and nothing to configure.

- **`IMAGO_ENABLED` has no effect any more.** `false` no longer keeps anyone on classic: from this
  release every signed-in page is Imago. Delete it from `.env`; leaving it does no harm.
- **If you were staying on classic,** every existing account needs its Imago agent before the new web
  starts. This release's `migrate` service does that, for tenant and self-host stacks. Update the
  compose file first.
- **To go back,** start the previous image. Its addresses are the old ones, so links copied from
  the new release (`/d/…`) do not open there.
- **Your own reverse proxy:** nothing to change if it sends every path to web. One that lists web's
  paths needs `/d`, `/account`, `/dm`, `/orgs`, `/notifications`, `/c` and `/p`. Keep `/imago`,
  `/dashboard` and `/settings` so old links redirect.
- **Check it,** signed out: `curl -sI https://<your address>/d` redirects to sign-in, and
  `/imago` answers `308` to `/d`.

## 2026-12 — Imago ships in the web image; the `imago` service is gone (IMX-3.2, IMX-3.10)

Web itself now serves Imago. The separate `imago` container, its image and port 3006 no
longer exist, and tenants get Imago from the web image they already run.

- **Tenant stack (`docker-compose.tenant.yml`):** every signed-in page is now Imago. Traefik needs
  no change: its rule already sends every path on the tenant's host to web. After step 1 and the new
  compose file, [the one-command upgrade](#upgrading-a-tenant-stack-with-one-command) does steps 2 to 4,
  except that it leaves old containers such as `imago` for you to remove.

  By hand, run each command with the tenant's usual `docker compose -f … -p …` options:
  1. Set `SENTRY_DSN=<your Sentry DSN>` in the tenant's `.env` if it is missing or blank, also when
     the control plane does the upgrade. Web, realtime and the processor do not start for a tenant without one, and
     every command you run by hand reads it from `.env`. What the control plane itself runs uses
     the control plane's own `SENTRY_DSN` instead, so tenants report to the same Sentry project.
  2. Update `docker-compose.tenant.yml` to this release, then pull and migrate:
     `docker compose pull && docker compose run --rm migrate`. If the migration stops with
     `agent_workspaces drive backfill (0411)`, run step 3,
     then migrate again; see
     [Every agent session has a drive](#2026-12--every-agent-session-has-a-drive-imx-50-migration-0411).
  3. The migration ends by giving every existing account its Imago agent. To run only that part,
     which is safe to repeat; see
     [Home drives and Imago agents](#home-drives-and-imago-agents-for-existing-users-img-43).
     It needs `ENCRYPTION_KEY`, which this release's `migrate` service passes from the tenant's
     `.env`:

     ```bash
     docker compose run --rm migrate bun scripts/backfill-imago-agents.ts --dry-run
     docker compose run --rm migrate bun scripts/backfill-imago-agents.ts
     ```
  4. Start: `docker compose up -d --remove-orphans web`, then `docker compose up -d`
  5. Check it, signed out: `curl -sI https://<slug>.pagespace.ai/d` redirects to sign-in.
- **Self-host (root `docker-compose.yml`):** rebuild, and let Compose remove the old container:
  `docker compose up -d --build --remove-orphans`.
  - In `.env`, delete `IMAGO_PROXY_ORIGIN` if you set it, and `http://localhost:3006` (or your
    own `:3006` address) from `ADDITIONAL_ALLOWED_ORIGINS`.
  - A reverse proxy that sent `/imago` to port 3006 must send it to web (port 3000).
  - `/imago/api/health` is gone; monitor web's `/api/health`.

## 2026-12 — Every agent session has a drive (IMX-5.0, migration `0411`)

Assistant sessions from before they were kept in the Home drive are moved into
their owner's Home drive. The migration stops, changing nothing, if such a
session's owner has no Home drive. The error starts with
`agent_workspaces drive backfill (0411)` and names the sessions. This applies to
self-host and tenant stacks. If it happens, provision the missing Home drives
and migrate again.

**`ENCRYPTION_KEY` must reach the script.** Without it the script stops before
changing anything; before this release it wrote activity-log entries as
`unknown@system`, which cannot be corrected; see [Home drives and Imago agents](#home-drives-and-imago-agents-for-existing-users-img-43).
Check that `.env` sets it. On a tenant stack, also update
`docker-compose.tenant.yml` first: its `migrate` service passes the key only
from this release.

Self-host:

```bash
docker compose run --rm migrate bun scripts/backfill-imago-agents.ts
docker compose run --rm migrate
```

Tenant stack:

```bash
TENANT="docker compose -p ps-<slug> -f docker-compose.tenant.yml --env-file /data/tenants/<slug>/.env"
$TENANT run --rm migrate bun scripts/backfill-imago-agents.ts
$TENANT run --rm migrate
```

`tenant-stack.sh upgrade` and the control plane's upgrade do both steps for you.
They refuse to run the script if `ENCRYPTION_KEY` does not reach it.

The migrations before `0411` are already applied at that point, so the script
runs against the schema it expects. If you are also upgrading past IMX-2.4
below, that same script is its step 3. The query that finds affected
accounts beforehand is in
[agent-sessions.md](../docs/2.0-architecture/agent-sessions.md) ("Every session
has a drive").

## 2026-12 — Imago is the default UI on self-host (IMX-2.4)

The root `docker-compose.yml` now opens PageSpace in Imago, and old
`/dashboard` links open the matching Imago screen.
There are no new migrations, but accounts that last signed in before the Imago
agents shipped need the agent backfill in step 3, which `migrate` now runs.

- **Self-host (root `docker-compose.yml`):**
  1. Check that `WEB_APP_URL` in `.env` is the address people open, for example
     `https://pagespace.example.com`. Imago builds its sign-in redirects on it.
     Unset, it uses `NEXT_PUBLIC_APP_URL`, then `http://localhost:3000`.
  2. Build the new images (the sign-in look is baked in) and
     migrate: `docker compose build && docker compose run --rm migrate`
  3. The migration ends by giving every existing account its Imago agent. Look for an
     `Imago backfill warning` in its output. To check that nobody is left, or to run only that part:

     ```bash
     docker compose run --rm migrate bun scripts/backfill-imago-agents.ts --dry-run
     docker compose run --rm migrate bun scripts/backfill-imago-agents.ts
     ```

     It is safe to repeat. `ENCRYPTION_KEY` must be set in `.env`; see
     [Home drives and Imago agents](#home-drives-and-imago-agents-for-existing-users-img-43).
  4. Start: `docker compose up -d --remove-orphans`
  5. Check it, signed out: `curl -sI http://localhost:3000/d` redirects to sign-in
  - `NEXT_PUBLIC_IMAGO_V3_AUTH`, `IMAGO_ENABLED`, `WEB_IMAGO_ENABLED` and
    `NEXT_PUBLIC_IMAGO_ENABLED` do nothing: delete them from your `.env`. Sign-in
    and the other signed-out pages have one look, the Imago one, whatever they say.
- **There is no staying on classic:** `IMAGO_ENABLED=false` no longer does that.
- **Desktop app:** it follows the server it is connected to, with no update.

## Personal billing final cutover (0338–0339)

Existing installations with `users.subscriptionGrandfathered` require an offline
maintenance window before these migrations. An ordinary compose upgrade refuses
at the migration entrypoint. Follow the [personal billing cutover runbook](../docs/personal-billing-cutover.md#docker-compose-and-tenant-upgrades):
back up, prepare final images, drain all old containers, verify/apply personal
billing normalization, run the migrate service with the one-off
`BILLING_CUTOVER_OFFLINE=true` assertion, and recreate only final images.
Keep the assertion false in the deployment environment and preserve data volumes.
Fresh databases and later upgrades do not need the assertion.

## 2026-11 — AI agent self-signup (Agent Signup, migrations `0389`–`0390`)

AI agents can create their own PageSpace accounts (ADR 0008): `/auth.md`,
the `/auth/agent` page and `pagespace signup --agent`. The three migrations run
with the normal migrate service; no data is rewritten.

- **Tenant stack:** on by default, nothing to set. The new hourly cron entry
  (`/api/cron/agent-lifecycle`, at :45 past each hour: deletes expired signup
  challenges and claims, and unclaimed agents that never signed in within 30
  days, up to 500 per run) ships
  in the `pagespace-cron` image — pull the new image with the rest.
- **Self-host (`DEPLOYMENT_MODE=onprem`):** off unless you add
  `AGENT_SIGNUP_ENABLED=true` to `.env`. Billing is off on-prem, so an agent
  account can use your AI providers without a person claiming it; enable it
  only if you want that. While it is off every agent route and page answers 404.
  If you schedule jobs yourself instead of running the `cron` service, add
  `GET /api/cron/agent-lifecycle` (signed like the other cron calls) once an hour.
- **Optional tuning (all deployments):** `AGENT_SIGNUP_POW_BITS` (proof-of-work
  difficulty, default `20`) and `AGENT_SIGNUP_GLOBAL_BUDGET` (agent accounts
  per rolling hour across the deployment, default `100`; `0` closes signup).
- **Your own reverse proxy:** route `/auth.md`, `/llms.txt`,
  `/.well-known/oauth-authorization-server`, `/auth/agent` and `/claim` to the
  web app (a catch-all to web already does). Per-address signup limits need
  `TRUSTED_PROXY_HOPS` — see the next section.

## 2026-09 — Declare your reverse proxy: `TRUSTED_PROXY_HOPS` (Agent Signup Phase 2b)

Outside Fly, the app no longer trusts `X-Forwarded-For` / `X-Real-IP` unless
you say how many reverse proxies sit in front of it. A caller who can reach the
app could forge those headers and get a fresh rate-limit bucket per request.

- **Tenant stack (`docker-compose.tenant.yml`, Traefik):** nothing to do. The
  compose file sets `TRUSTED_PROXY_HOPS: "1"` on `web`.
- **Self-host behind nginx / Caddy / a load balancer:** add
  `TRUSTED_PROXY_HOPS=1` (one proxy that appends the client to
  `X-Forwarded-For`; use `2` with a CDN in front of it) to the `web` service's
  environment. The proxy must set `X-Forwarded-For` — `X-Real-IP` alone is not
  enough, because Next.js fills a missing `X-Forwarded-For` with the proxy's own
  address. Only do this if the app is NOT reachable except through those
  proxies.
- **App reached directly (no proxy):** leave it unset — but know that the app
  then cannot tell clients apart safely (any caller can write
  `X-Forwarded-For`), so every visitor shares ONE rate-limit bucket. Put a
  reverse proxy in front and declare it if per-client limits matter.

Symptom of a missing setting: every visitor shares ONE rate-limit bucket (all
clients resolve to `unknown`), so a burst of failed sign-ins from anyone can
throttle everyone. The web app logs `TRUSTED_PROXY_HOPS is unset` once when a
request carries a proxy's fingerprint (`X-Real-IP`, or a multi-entry
`X-Forwarded-For`) that it is ignoring.

## 2026-08 — ⚠️ Minimum upgrade path: workspace membership becomes a node tree (`0255` → `0256`)

**Two separate concerns, with different audiences — read the one that is yours:**

- **The minimum upgrade path** (immediately below) is a DATA-LOSS hazard, and it
  applies only to tenant / self-host deployments that **skip releases**. Cloud
  rolls every release in order and is not exposed to it.
- **The deploy window** (`⚠️ 0256 has a deploy window` further down) is an
  AVAILABILITY concern and applies to **every** deployment, cloud included.

A workspace's membership (which threads belong to a session) and its layout
(where each one is shown) used to be two structures — `conversations."workspaceId"`
plus four `agent_workspace_pane_*` / `_layout_*` tables. They are now one flat
tree in `agent_workspace_nodes`. That moved in three steps, and the third one is
destructive:

| step | migration | what it does |
|------|-----------|--------------|
| expand | `0255_clear_phil_sheldon` | creates `agent_workspace_nodes` / `agent_workspace_node_revs`. Purely additive. |
| backfill | *(a script, run between releases)* | derives every existing workspace's tree from the legacy rows |
| contract | `0256_parched_bloodscream` | `DROP TABLE` on all four legacy tables, `DROP COLUMN` on `conversations."workspaceId"` and `"closedInWorkspaceAt"` |

**THE RULE: you must pass through a release that carries `0255` and stop there
long enough to run the backfill. Do not jump a pre-`0255` deployment straight to
this release.**

`runMigrations` applies every pending migration in ONE invocation, so a
deployment sitting below `0255` that pulls this release applies `0255` and
`0256` back to back. `0255` creates the node tables EMPTY; `0256` then deletes
the only rows that could have filled them. **The backfill script that bridged
them is deleted in this release** — its source tables no longer exist, so it
cannot run and is not shipped. The result of skipping is every session opening
empty, with its threads reachable only through past-conversation history, and
nothing left in the database to repair it from.

For a version-skipping upgrade:

1. **Take a database snapshot.** This is the only migration in this epic that
   destroys data, and there is no reverse migration.
2. Upgrade to a release containing `0255` and **not** `0256`, and let it come
   up.
3. Run the node backfill **from that release's migrate image** — not from this
   one. `scripts/backfill-agent-workspace-nodes.ts` is DELETED here, because
   after `0256` the tables it reads no longer exist, so it cannot run and is not
   shipped. Pull the `0255` release's image explicitly and run
   `bun scripts/backfill-agent-workspace-nodes.ts` on it (dry by default; re-run
   with `--apply`). It is safe to re-run — it skips any workspace already
   through the node model.
4. Confirm the census reports zero skipped workspaces and `members in == pane
   nodes out`, then upgrade to this release.

If you have already upgraded past `0255` and only then discovered the data is
gone, the backfill cannot help: its source tables were dropped. Restore the
snapshot from step 1 and start again. That is the whole reason step 1 is step 1.

**Already at `0255` with the backfill run?** Nothing to do for the data —
`0256` applies cleanly and touches no node row. (Still read the deploy-order
section below, which applies to every deployment including cloud.)

**Run the check below BEFORE applying `0256`, while the database is still at
`0255`.** It reads `conversations."workspaceId"` and `"closedInWorkspaceAt"`,
which are the columns `0256` drops — afterwards it cannot run at all, and there
is no post-`0256` equivalent, because the whole question is about data that will
no longer exist. This is a pre-flight, not a post-check.

It should return only conversations whose session has since been ENDED (ending a
session destroys its tree, and nothing retires the legacy column, so a pointer
with no node is expected and benign):

```sql
SELECT c.id, c."workspaceId", w."endedAt"
  FROM conversations c
  LEFT JOIN agent_workspaces w ON w.id = c."workspaceId"
 WHERE c."workspaceId" IS NOT NULL AND c."isActive" AND c."closedInWorkspaceAt" IS NULL
   AND NOT EXISTS (SELECT 1 FROM agent_workspace_nodes n
                    WHERE n."targetKind" = 'chat' AND n."targetId" = c.id);
```

Any row whose `endedAt` is NULL is membership that is about to be lost — stop
and run the backfill before upgrading.

To confirm afterwards that the tree is intact, ask a node-only question instead
— every live workspace should hold a root:

```sql
SELECT w.id, w."endedAt",
       (SELECT count(*) FROM agent_workspace_nodes n WHERE n."rootId" = w.id) AS nodes
  FROM agent_workspaces w
 WHERE w."endedAt" IS NULL
   AND NOT EXISTS (SELECT 1 FROM agent_workspace_nodes n
                    WHERE n."rootId" = w.id AND n."nodeType" = 'root');
```

### ⚠️ `0256` has a deploy window, and it is ACCEPTED — know what it costs

**This applies to EVERY deployment, cloud included — it is not a
version-skipping concern.** No data is at risk; this is availability only.

`0256` is a CONTRACT migration, so the usual order is backwards for it. The
pipeline (`.github/workflows/docker-images.yml`) runs the migrate one-shot and
only then rolls `web`, which means the PREVIOUS image serves against the
contracted schema for the length of that roll. That image still declares both
columns in its Drizzle schema, and Drizzle names every declared column
explicitly rather than emitting `SELECT *`:

```
select "id", "userId", "title", "type", "contextId", "workspaceId",
       "closedInWorkspaceAt", "agentPageId", … from "conversations"
```

so every unprojected `.select().from(conversations)` fails with
`column "workspaceId" does not exist` (SQLSTATE 42703) until the roll finishes.
Three such selects exist, and one of them is on the main chat path:

| what | file |
|---|---|
| `conversationRepository.getConversation()` — **17 non-test callers**, including `handle-chat-turn.ts` and `page-chat-turn.ts` (sending a message), the sandbox/session agent tools, the claim route, and the `/api/v1` conversation routes | `apps/web/src/lib/repositories/conversation-repository.ts:738` |
| `GET /api/v1/conversations` (the public API pagespace-cli uses) | `apps/web/src/app/api/v1/conversations/route.ts:90` |
| `GET /api/ai/global/[id]/messages` (global-assistant history) | `apps/web/src/app/api/ai/global/[id]/messages/route.ts:36` |

This is the same shape as `0252`'s window (documented below) but with a **much**
wider blast radius. `0252` degraded the Agents sidebar and the layout endpoints;
this one reaches `getConversation`, which sits on the chat turn itself — so in
the pipeline's default order, **sending a message 500s for the length of the
roll**, not merely a sidebar.

**This window is a deliberate, accepted trade for this release**, on the same
reasoning `0252` was accepted: the degradation is bounded to the migrate→roll
gap and it is loud (500s), not silent, and no data is at risk in either
direction. Ship it in the default order and the window closes on its own when
the roll completes.

**If you want to avoid it, you can, and it costs nothing:** the NEW image is
forward compatible with the un-contracted schema — it never names either column,
and both are nullable, so it runs correctly against a database that still has
them. Any deployment that would rather not take the window can simply invert the
order for this one release:

1. Deploy `web` (and `realtime`) on the new image FIRST, against the database
   still at `0255`.
2. Run the migrate one-shot once the roll has completed.

That is the recommended sequence for a self-host stack upgrading by hand, where
inverting costs nothing. Cloud takes the default order and the window with it.

## 2026-08 — `agent_sessions` becomes `agent_workspaces` (epic #2161, Phase 5)

## 2026-08 — `agent_sessions` becomes `agent_workspaces` (epic #2161, Phase 5)

**Applies to every deployment.** Migration `0254_agent_workspaces_rename` renames
the agent-session tables, columns, indexes, constraints and the Sprite-reclaim
trigger so the schema matches the vocabulary the code has used since Phase 1:

| Before | After |
|---|---|
| `agent_sessions` | `agent_workspaces` |
| `agent_session_shells` | `agent_workspace_shells` |
| `agent_sessions.sessionKey` | `agent_workspaces.spriteKey` |
| `agent_session_shells.sessionId` | `agent_workspace_shells.workspaceId` |
| `agent_session_shells.streamSessionId` | `agent_workspace_shells.spriteExecId` |
| `conversations.sessionId` | `conversations.workspaceId` |
| `conversations.closedInSessionAt` | `conversations.closedInWorkspaceAt` |

**Nothing is dropped, recreated or rewritten.** Every statement is an
`ALTER ... RENAME`, so no row is touched and **no `agent_workspaces.id` value
changes** — which is the property that matters most here: every Sprite (the VM
backing a workspace's sandbox) is provisioned under a name HMAC-folded from that
id, so a rewritten id would orphan every running machine and strand its
persistent filesystem. The `machine_sprite_reclaims` AFTER DELETE trigger rides
the rename intact (`ALTER TABLE RENAME` carries triggers; `DROP TABLE` would
not), and the migration test deletes a real row to prove it still fires.

**Compat shims — valid for ONE release.** The migration installs auto-updatable
views named `agent_sessions` and `agent_session_shells` exposing the old column
names, and the app aliases `/api/agent-sessions/**` to
`/api/agent-workspaces/**` and still parses `?session=` alongside `?workspace=`.
They exist for the rolling-deploy window and the follow-up contract PR removes
all of them.

**⚠️ Do not skip the release that contains this migration.** A deployment that
jumps from a pre-0254 image straight past the next release lands on code that
has already dropped the shims, against a database whose views were never
created — the exact version-skipping hazard these notes exist for. Upgrade to
this release first, let it come up, then continue.

**One gap, deliberately:** `conversations` keeps its own table name, so there is
no name left to hang a compat view on and its two renamed columns have **no
shim**. Between the migrate one-off finishing and `web` finishing its roll, a
still-running pre-rename web instance will error on the agent session-listing,
claim, close and reopen reads. Chat, pages and sandboxes are unaffected, and the
window closes as soon as the roll completes. For a single-node self-host stack
(`migrate` one-shot gates the services), there is no window at all.

Take the usual pre-upgrade database snapshot. Rolling back to a pre-0254 image
requires renaming the tables and columns back.

## 2026-08 — Minimum upgrade path: agent pane grid (epic #2161, Phase 3 contract)

**Applies to tenant / self-host deployments that skip releases.** Cloud rolls
every release in order and needs nothing here.

The agent-session pane grid moved from a `agent_sessions.workspaceState` jsonb
blob to relational rows (`agent_workspace_pane_columns` /
`agent_workspace_panes` behind `agent_workspace_layout_revs`) in two steps:

| step | migration | what it does |
|------|-----------|--------------|
| expand | `0247_vengeful_veda` | creates the row tables, promotes every blob into them, KEEPS the blob and dual-writes it |
| contract | `0252_mighty_shaman` | final promotion sweep, refuses-to-drop guard, then `DROP COLUMN "workspaceState"` |

**The rule: never apply `0252` in the same `migrate` run as `0247` while the
old application image is still what restarts afterwards.** The two migrations
are safe to run back-to-back (0252 re-sweeps anything 0247 promoted, and the
guard proves nothing is lost) — what is NOT safe is leaving an application
image older than this release pointed at the contracted schema. A pre-0252
image still `SELECT`s and `UPDATE`s `workspaceState`, so the sessions list and
the pane-layout `GET`/`PUT` fail with `column "workspaceState" does not exist`
until the new image is up.

So, for a version-skipping upgrade:

1. Pull the new images FIRST (`docker compose pull`), so the post-migrate
   restart brings up code that never mentions the column.
2. Run `migrate` once — it applies every pending migration including 0247 and
   0252 in order.
3. Start the stack.

Degradation if you do it out of order is bounded to the window between the
migrate one-shot and the restart, and it is loud (500s on the agents sidebar
and the workspace route), not silent. Rolling back to a pre-0252 image after
the fact requires restoring the column, so take the usual pre-upgrade database
snapshot.

**If `migrate` HALTS** with `Refusing to drop agent_sessions."workspaceState"`,
that is the pre-drop guard doing its job: it found pane bindings that exist in
the blob and nowhere else, and it prints the affected session ids (up to 50).
Nothing has been dropped and the migration is safe to re-run. For each listed
session either open it once in the new client (its verbs rewrite the rows) or,
if you would rather take the blob wholesale, `DELETE FROM
agent_workspace_pane_columns WHERE "workspaceId" = '<id>'` — the migration's
sweep then promotes that session's blob from scratch on the next run.

## 2026-07 — Audit trust-plane mode contract (issue #890)

How a deployment's `adminDb` mode is resolved from env — this governs where
security audit writes land:

| `ADMIN_DATABASE_URL` | flags | mode | behavior |
|----------------------|-------|------|----------|
| set, valid postgres URL | — | `dedicated` | writes to the dedicated Admin PG (trust plane) |
| set, **invalid** URL | — | `fail` | halts (a positive misconfiguration must never silently degrade) |
| unset | `AUDIT_TRUST_PLANE_REQUIRED=true` | `fail` | halts loudly — you declared the trust plane required but did not configure it |
| unset | `ADMIN_DB_BREAK_GLASS=true` | `break-glass` | writes to the **main** DB + a LOUD alert on every process (explicit emergency override) |
| unset | neither flag | `main-db` | writes to the **main** DB, **SILENTLY** — the pre-trust-plane default |

Precedence when several apply (highest first):

1. **`ADMIN_DATABASE_URL` set but invalid** → `fail` (a positive misconfiguration
   must never silently degrade — beats every flag).
2. **`AUDIT_TRUST_PLANE_REQUIRED=true`** (URL unset) → `fail` (declared enforcement
   wins over both the emergency override and the silent default).
3. **`ADMIN_DB_BREAK_GLASS=true`** (URL unset, not required) → `break-glass`.
4. **neither flag** (URL unset) → `main-db`.

So with URL unset and BOTH flags armed, `AUDIT_TRUST_PLANE_REQUIRED` wins → `fail`
(the stricter declared intent is honored).

"Fail-closed" here refers only to **flag PARSING**: `true` is the sole value that
arms either flag (`TRUE`, `1`, ` true `, `''` do not). It does NOT mean both
flags fail the process — `ADMIN_DB_BREAK_GLASS=true` deliberately *degrades* to
the main DB (loudly); only `AUDIT_TRUST_PLANE_REQUIRED=true` (or an invalid URL)
halts.

**Unconfigured deployments need no action.** If you have not adopted the
dedicated Admin PG, leave `ADMIN_DATABASE_URL` unset and both flags unset: audit
writes run against the main application database exactly as they did before the
trust-plane epic, with no alert noise. Set `AUDIT_TRUST_PLANE_REQUIRED=true`
**only** if you WANT a missing `ADMIN_DATABASE_URL` to fail closed (i.e. you have
adopted the trust plane and a missing URL should halt rather than fall back).
`ADMIN_DB_BREAK_GLASS` is now purely an explicit emergency override.

> **Why this changed:** an earlier revision made an unset `ADMIN_DATABASE_URL`
> resolve to `fail`. Because audit writes are fire-and-forget, every write then
> threw and was swallowed as a warn log — security audit logging was silently
> broken wherever the Admin PG had not been provisioned. The default is now
> `main-db` (silent, working); loud failure is opt-in.

### Post-merge prod step (Fly) — drop the break-glass alert noise

The incident was mitigated live by setting `ADMIN_DB_BREAK_GLASS=true` on the
Fly apps, which restored main-DB audit writes but fires a loud alert on every
process. Once this change is deployed, the unconfigured→`main-db`-silent default
takes over, so **unset the break-glass flag** on each app to stop the noise:

```bash
fly secrets unset ADMIN_DB_BREAK_GLASS -a pagespace-web
fly secrets unset ADMIN_DB_BREAK_GLASS -a pagespace-processor
fly secrets unset ADMIN_DB_BREAK_GLASS -a pagespace-realtime
fly secrets unset ADMIN_DB_BREAK_GLASS -a pagespace-admin
```

Do this only AFTER the new code is deployed to each app. With the flag gone and
`ADMIN_DATABASE_URL` still unset, each app resolves to `main-db` and audit
writes continue against the main DB silently.

> ⚠️ This is safe **only because** `AUDIT_TRUST_PLANE_REQUIRED` is NOT set on
> these apps (unset → precedence rule 4 → `main-db`). If you had armed
> `AUDIT_TRUST_PLANE_REQUIRED=true` without configuring `ADMIN_DATABASE_URL`,
> unsetting break-glass would drop the app to `fail` (precedence rule 2) and
> break audit writes again. In that case, first set a valid `ADMIN_DATABASE_URL`
> (adopt the trust plane) or unset `AUDIT_TRUST_PLANE_REQUIRED` before removing
> break-glass. Verify with `fly secrets list -a <app>` that neither
> `ADMIN_DATABASE_URL` nor `AUDIT_TRUST_PLANE_REQUIRED` is present before running
> the unset commands above.

## 2026-07 — Phase 1 admin database (issue #890)

The stack now runs a second PostgreSQL container, `postgres-admin` (the
"trust plane"), holding the tamper-evident security audit chain in isolation
from the app database. The compose file introduces three new variables and
**refuses to start** without `ADMIN_POSTGRES_PASSWORD` (the other two have
compose-level defaults — see Notes):

```
required variable ADMIN_POSTGRES_PASSWORD is missing a value:
ADMIN_POSTGRES_* missing from .env - see infrastructure/UPGRADE.md (Phase 1 admin DB)
```

### Steps

1. Generate a password for the admin database (32 alphanumeric characters,
   same shape `generate-tenant-env.sh` uses):

   ```bash
   openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 32; echo
   ```

2. **Append** the following lines to the **existing** `.env`
   (e.g. `/data/tenants/<slug>/.env`) — do not remove or change any existing
   line. These mirror the `--- Admin Database (trust plane) ---` section of
   `env.tenant.template`:

   ```dotenv
   # --- Admin Database (trust plane) ---
   ADMIN_POSTGRES_DB=pagespace_admin
   ADMIN_POSTGRES_USER=pagespace
   ADMIN_POSTGRES_PASSWORD=<paste the generated password>
   ```

3. Pull and restart the stack as usual — via the wrapper if you deploy with it:

   ```bash
   ./scripts/tenant-stack.sh upgrade <slug>
   ```

   or with docker compose directly:

   ```bash
   docker compose -p ps-<slug> -f docker-compose.tenant.yml --env-file /data/tenants/<slug>/.env up -d
   ```

   The `migrate` one-shot now waits for both databases to be healthy and runs
   `db:migrate` followed by `db:migrate:admin`; the admin database reaches
   full schema (partitioned chain tables, zero-trust roles) on first boot.

### Notes

- `ADMIN_POSTGRES_DB` / `ADMIN_POSTGRES_USER` have compose-level defaults
  (`pagespace_admin` / `pagespace`); only `ADMIN_POSTGRES_PASSWORD` is
  strictly required. Set all three anyway so the `.env` matches the template.
- The admin database gets its own volume (`postgres_admin_data`); no existing
  data is touched.
- `ADMIN_POSTGRES_*` is the owner/bootstrap role and is handed only to the
  `postgres-admin` container and the `migrate` one-shot. Runtime services
  (web/processor/realtime) hold no admin credentials in Phase 1 — per-service
  least-privilege LOGIN roles arrive with the Phase 2 audit-write cutover.
- `ADMIN_DB_BREAK_GLASS=true` is an explicit emergency override only (audit
  writes fall back to the main DB and alert loudly). It is not a supported
  steady state — do not set it during a normal upgrade. See the trust-plane
  behavior section below for the full mode contract.

## 2026-07 — Phase 2 per-service admin login users (issue #890)

Runtime services no longer touch the admin database as its owner. The
`migrate` one-shot now runs `db:provision:admin-users` after
`db:migrate:admin`, creating one least-privilege LOGIN user per service and
attaching it to the NOLOGIN role templates from `drizzle-admin/0001`:

| login user               | granted templates          | used by             |
|--------------------------|----------------------------|---------------------|
| `admin_app_user`         | `admin_app`                | web                 |
| `admin_processor_user`   | `admin_chainer`, `admin_siem` | processor        |
| `admin_reader_user`      | `admin_reader`             | admin app (read-only) |
| `admin_gdpr_eraser_user` | `admin_gdpr_eraser`        | web GDPR pseudonymization route (Art 17 — column-scoped UPDATE on exactly the 6 PII columns, via `ADMIN_ERASER_DATABASE_URL`) |

`ADMIN_POSTGRES_*` (the owner) is now consumed **only** by the
`postgres-admin` container and the `migrate` one-shot. The compose stack
**refuses to start** without the four new password variables:

```
required variable ADMIN_APP_PASSWORD is missing a value:
ADMIN_APP/PROCESSOR/READER_PASSWORD missing from .env - see infrastructure/UPGRADE.md (Phase 2 admin login users)
```

### Steps (tenant / self-host)

1. Generate four passwords (alphanumeric is **required** — the compose stack
   embeds them in `ADMIN_DATABASE_URL` without URL-encoding):

   ```bash
   for i in 1 2 3 4; do openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 32; echo; done
   ```

2. **Append** to the **existing** `.env` (mirroring the
   `--- Admin Database (trust plane) ---` section of `env.tenant.template`;
   as always, never re-run `generate-tenant-env.sh` on a live deployment):

   ```dotenv
   ADMIN_APP_PASSWORD=<generated password 1>
   ADMIN_PROCESSOR_PASSWORD=<generated password 2>
   ADMIN_READER_PASSWORD=<generated password 3>
   ADMIN_ERASER_PASSWORD=<generated password 4>
   ```

3. Pull and restart the stack as usual. Provisioning is idempotent and
   rotation-safe: re-running with a changed password rotates that login
   user's password.

### Fly (cloud) secret matrix

Owner credentials never sit in any Fly app's runtime secrets. The CI admin
migrate machine takes the owner URL from a **GitHub Actions secret** passed
to the one-shot machine only (`migrate-admin.ts` prefers
`ADMIN_DATABASE_URL_MIGRATE` over any inherited runtime URL):

| where                              | secret                       | value (connects as)      |
|------------------------------------|------------------------------|--------------------------|
| GitHub Actions (repo secret)       | `ADMIN_DATABASE_URL_MIGRATE` | owner — migrations + provisioning only |
| Fly `pagespace-web`                | `ADMIN_DATABASE_URL`         | `admin_app_user`         |
| Fly `pagespace-web`                | `ADMIN_ERASER_DATABASE_URL`  | `admin_gdpr_eraser_user` (GDPR pseudonymization route only) |
| Fly `pagespace-processor`          | `ADMIN_DATABASE_URL`         | `admin_processor_user`   |
| Fly `pagespace-admin`              | `ADMIN_DATABASE_URL`         | `admin_reader_user`      |
| Fly `pagespace-realtime`           | — (no audit path)            | —                        |

Provisioning the login users on Fly: run `bun run db:provision:admin-users`
once (e.g. on a one-shot machine or via `fly ssh console`) with
`ADMIN_DATABASE_URL_MIGRATE` set to the owner URL and the four
`ADMIN_*_PASSWORD` values exported for that run — then set each app's
runtime `ADMIN_DATABASE_URL` (and web's `ADMIN_ERASER_DATABASE_URL`) from
the matrix above. With `ADMIN_DB_MIGRATIONS_ENABLED=true`, the CI step fails
fast if `ADMIN_DATABASE_URL_MIGRATE` is missing.

Without `ADMIN_ERASER_DATABASE_URL`, the admin GDPR pseudonymization
endpoint refuses with 503 (it never silently skips the Admin PG or falls
back to another identity) — everything else is unaffected.

## 2026-07 — Phase 2 security_audit_log backfill & legacy freeze (issue #890)

Post-cutover, NEW security audit events chain in the Admin PG while all
pre-cutover history still sits in the MAIN db — invisible to the default
readers and to SIEM until it is backfilled. `scripts/backfill-audit-db.ts`
copies every legacy row admin-ward byte-for-byte (id, `chain_seq`,
`previous_hash`, `event_hash`, timestamp, encrypted PII columns preserved;
`emission_hash` stays NULL as the legacy-era marker), proves the WHOLE chain
genesis→head in the admin store, then — as a separate, explicitly confirmed
step — write-freezes the legacy table.

**ORDER IS LOAD-BEARING.** The chainer links its first batch onto whatever
the admin chain head is. Run the backfill BEFORE the chainer's first run and
the eras link seamlessly; let the chainer run first and it chains from
`'genesis'`, which can never be joined to the legacy history (chain columns
are append-only by design — no role can re-link them). The script refuses
that state (`unlinked_emission_era`), and the chainer itself refuses the
genesis link outright: on an empty admin head it logs
`REFUSING to chain … from a GENESIS head` and leaves the ingest rows
buffered until the backfill plants the legacy head
(`AUDIT_CHAINER_ALLOW_GENESIS` gate, below). Prevention is this run order:

1. **Prereqs.** Admin PG provisioned + migrated through `drizzle-admin/0008`,
   login users provisioned (previous sections). `ADMIN_DB_BREAK_GLASS` must
   NOT be set — the script refuses while break-glass is armed.
2. **Stop the processor** (tenant: `docker compose stop processor`; Fly:
   `fly scale count 0 -a pagespace-processor`). Web STAYS UP: with the
   Phase 2 cutover live, its audit events buffer losslessly in
   `security_audit_ingest`, which only the (stopped) chainer drains. SIEM
   delivery is also paused with the processor — nothing advances cursors.
3. **Dry-run** with the owner identities (never runtime roles — planting
   rows, `setval`, and historical-partition DDL exceed their grants on
   purpose):

   ```bash
   DATABASE_URL=<main owner url> \
   ADMIN_DATABASE_URL_MIGRATE=<admin owner url> \
     bun scripts/backfill-audit-db.ts
   ```

   Sanity-check the plan line: main row count, admin legacy/emission counts,
   the anchor row (the SIEM cursor watermark, committed last).
4. **Apply**: same command with `--apply`. The script holds the chainer's own
   advisory lock for the whole run (a forgotten-running chainer no-ops
   `lock_busy`), creates historical monthly partitions, copies in `chain_seq`
   order (batched, resumable; reruns are idempotent via ON CONFLICT), aligns
   `security_audit_log_chain_seq_seq` PAST the max legacy seq BEFORE the
   chainer can run again, plants the SIEM anchor row LAST (so when the
   deferral gate sees it, every legacy row is already visible), then asserts
   row-count parity, head-hash equality, era-boundary linkage, and a FULL
   era-aware genesis→head `verifySecurityAuditChain`. Exit 0 = all green;
   anything else: fix, re-run (safe), do NOT proceed.
5. **Start the processor.** Watch for `[audit-chainer] Chained N events
   (verify-on-append ok…)` — the first batch links onto the legacy head —
   and confirm SIEM: the `awaiting_backfill` deferral log line stops and the
   security source resumes delivery exactly once from its watermark.
6. **Soak**: the `verify-audit-chain` cron must be green (composite: chain +
   anchors), and forensic queries now see full history.
7. **Freeze** (separate invocation, deliberately not combinable with
   `--apply`):

   ```bash
   AUDIT_FREEZE_CONFIRMED=true \
   DATABASE_URL=<main owner url> \
   ADMIN_DATABASE_URL_MIGRATE=<admin owner url> \
     bun scripts/backfill-audit-db.ts --freeze
   ```

   Re-proves parity + genesis→head first, then revokes INSERT/DELETE/TRUNCATE
   on the main table and installs guard triggers that raise on every write —
   owner connections included — EXCEPT UPDATEs confined to the 6 eraser-scope
   PII columns, so the dual-store GDPR pseudonymization route keeps working
   against the retained legacy rows (Art 17 outlives the freeze).

### `AUDIT_CHAINER_ALLOW_GENESIS` — fresh installs ONLY

The chainer refuses to chain from a `'genesis'` (empty) admin head unless
the processor has `AUDIT_CHAINER_ALLOW_GENESIS=true`:

- **Fresh install** (no legacy `security_audit_log` rows anywhere): set it on
  the processor — there is no legacy history, so the genesis link is correct
  and there is nothing to backfill.
- **Upgrade** (legacy rows exist in the main db): NEVER set it. The head
  stays empty until step 4 above plants the legacy rows; the chainer's
  refusal (`genesis_refused` outcome, loud log every 30s cycle) is the guard
  that keeps a processor started too early from forking the eras. Once the
  backfill lands, the head is non-genesis and chaining resumes on its own —
  the flag is not needed afterwards on either path.

### Notes

- **Break-glass after the freeze can no longer append to the legacy table.**
  This is accepted by design: break-glass is an emergency-degraded mode, and
  post-freeze its audit writes fail loudly instead of silently forking
  history. Emergency unfreeze (owner, document the incident):
  `DROP TRIGGER security_audit_log_freeze ON security_audit_log;`
  `DROP TRIGGER security_audit_log_freeze_truncate ON security_audit_log;`
- **If the chainer ran first** (`unlinked_emission_era` refusal — only
  reachable when `AUDIT_CHAINER_ALLOW_GENESIS=true` was wrongly set on an
  upgrade): while the
  seeded SIEM cursor is still deferring, nothing external consumed the
  genesis-era rows — the owner can move them back into
  `security_audit_ingest` and delete them from the chained table, then run
  the backfill and let the chainer re-chain them onto the legacy head (exact
  SQL in the script header). DO NOT do this if anchoring
  (`AUDIT_ANCHOR_ENABLED`) was already on: published anchors are append-only
  witnesses (receipts table + S3 Object-Lock) and would attest tamper
  forever. In that case escalate; do not improvise.
- **Legacy cursor still `__cursor_init__`** (SIEM initialized but never
  delivered pre-flip): the seed copies the sentinel and there is no anchor
  row to gate on — the run order above (backfill before the processor
  starts) is the only protection. The script warns when it finds no anchor.
- **DROP of the legacy table is deliberately NOT part of this procedure** —
  it stays read-only through the soak period and is dropped by a Phase 6
  follow-up (tracked on the #890 board) once the admin store has soaked.
- **Rehearsal** (never against production): the wire-connected suites are the
  runbook in test form —
  `scripts/__tests__/backfill-audit-db.integration.test.ts` (plant/parity/
  verify/freeze) and
  `apps/processor/src/workers/__tests__/audit-backfill-flip.integration.test.ts`
  (real chainer + SIEM choreography). Start a scratch PG16
  (`docker run --rm -d --name pagespace-admin-smoke -p 55432:5432 -e
  POSTGRES_USER=admin -e POSTGRES_PASSWORD=admin -e
  POSTGRES_DB=pagespace_admin postgres:16`) and run both with
  `ADMIN_DATABASE_URL=postgresql://admin:admin@localhost:55432/pagespace_admin`.

## 2026-08 — `chat_messages` dropped, one message table (epic "Agent-Session Single Source of Truth", Phase 4 PR 15)

Migration **0253** DROPs `chat_messages` and `messages."pageId"`. **This is the
one migration in the epic with no code-level rollback.** Reverting the
deployment restores the readers, not the rows.

### MINIMUM UPGRADE PATH — you must pass through a release that carries the backfill

`chat_messages` was merged into `messages` across four releases. 0253 assumes
the copy is complete. A deployment that jumps straight from a pre-merge release
to this one is handled — 0253 re-runs the copy itself, because tenant/onprem
deployments can skip versions and have no operator to run a script — but the
supported path is still to land **at least one release that contains migration
0251** (`chat_messages VALIDATE CONSTRAINT`, the receipt that the copy is
completable) before this one, and to let it run.

Concretely: **do not deploy this release in the same step as a release older
than 0249.** 0249 synthesises the `conversations` rows that legacy page-chat
messages need; 0251 proves none are missing and RAISEs, naming the rows, if any
are. Both must have applied — and been looked at — before 0253 drops the table
they describe. This release must also ship **at least one release after** the
one containing 0251 (the soak gate), not alongside it.

If 0253 aborts, it is telling you `chat_messages` still holds rows `messages`
does not represent. It names up to 50 ids. The table is untouched; repair the
rows and re-run. Repair is a human decision — one option hands someone a chat
history and the other destroys one — so the migration will not guess.

### 1. TAKE A DATABASE SNAPSHOT FIRST — non-negotiable

There is no `--down`. Verify you have a restorable dump **from after your last
write and before this deploy**.

Cloud (Fly). The daily dump is produced by the scheduled `pagespace-db-backup`
machine (`fly/backup/backup.sh` in PageSpace-Deploy: `pg_dump -Fc` → AES-256 →
Tigris at `s3://$BUCKET_NAME/db-backups/pagespace-<date>.dump.enc`). Confirm
today's object exists before deploying:

```bash
aws s3 ls "s3://$BUCKET_NAME/db-backups/" --endpoint-url "$AWS_ENDPOINT_URL_S3"
```

If the newest object predates recent writes, do not rely on it — take a Fly
volume snapshot of the `pg_data` volume as well and confirm it lands:

```bash
flyctl volume snapshots list <pg_data-volume-id>
```

Restore path, for the record (`fly/FLY.md`, "Database Operations"):

```bash
fly proxy 5433:5432 -a pagespace-db &
pg_restore --no-owner --no-privileges -h localhost -p 5433 -U pagespace -d pagespace <dump>
```

Tenant / self-host: take your own `pg_dump -Fc` of the stack's database before
pulling the new compose stack. The migrate one-shot runs before the services
roll, so once it has succeeded the table is gone.

### 2. What changes, operationally

- **A cron job disappears.** `reconcile-message-unification` is removed from
  `docker/cron/crontab` along with its route. If you monitor cron logs, the
  `/var/log/cron/reconcile-message-unification.log` file simply stops being
  written; nothing needs to be un-scheduled by hand, the new image ships the
  new crontab.
- **`purge-deleted-messages` reports one fewer field.** `chatMessagesPurged` is
  gone from that cron's JSON response and audit detail. Anything scraping it
  should read `globalMessagesPurged`, which now counts every message.
- **Retention reports 13 tables, not 14.** `chat_messages` leaves the
  `runRetentionCleanup` result list.
- **Tenant export bundles no longer carry a `chat_messages` INSERT**, and
  `messages` no longer carries a `pageId` column. `conversations` gains
  `agentPageId`. Bundles produced by an OLDER exporter will not import into a
  0253 database.

---

## Home envs for existing Home drives (migration `0388_drive_env_home`)

Every Home drive now has a default environment, **Home**: the one machine the
owner's Global Assistant and Imago sessions run in, instead of a fresh sandbox
per conversation. Every account gets it, on every plan: at sign-in, or when Imago
is next opened. This backfill gives it to all existing accounts at once instead.
Run it after deploying the release that carries `0388` (additive: an
`isHome` column and a partial unique index).

```bash
bun scripts/backfill-home-envs.ts --dry-run          # counts drives that would get Home, writes nothing
bun scripts/backfill-home-envs.ts --batch-size 100   # the real run; --limit N caps the drives
```

Needs only `DATABASE_URL`. It calls `ensureHomeDriveEnv` (the lazy path's own
service) for each HOME drive that has no Home env yet: it mints an env named
"Home", or flags an existing Sprite env the user already named "Home". No
sandbox is provisioned and the env cap is not charged. A drive whose org turns
persistent environments off is counted as refused and left alone. Safe to
re-run and safe beside live traffic (per-drive advisory lock, one Home per
drive enforced by the index). Any failed drive makes the exit code 1 and is
listed by id; output never names a user beyond their id.

---

## Home drives and Imago agents for existing users (IMG-4.3)

Every user now gets the built-in Imago agent as an AI_CHAT page in their Home
drive, provisioned by
`provisionHomeDriveIfNeeded` at sign-in. A user who never signs in again would
never get them — nor a Home drive, if they predate it (the old Home-drive
backfill was archived). Run once, after deploying the release that provisions
the agents (its migrations, `0333_user_builtin_agents` and
`0334_imago_drive_access`, are additive and apply first).

**Self-host and tenant stacks run it for you,** at the end of the `migrate`
service, so on every upgrade and every `docker compose up`. Once every account
has its agent it finds nothing to do and changes nothing.

- **Some accounts fail:** web starts, and
  `docker compose logs migrate` ends with `Imago backfill warning`, the ids and
  the command to retry. Those people have no working Imago until it succeeds;
  everyone else is unaffected. Every later `up` tries them again.
- **The run itself fails:** `ENCRYPTION_KEY` is missing or too short while there
  is work to do, the database is the problem, or every one of several accounts
  fails and nobody has a working Imago agent yet. Then `migrate` fails and Compose does not start web. Read
  `docker compose logs migrate`, fix the cause and run the same command again. To
  bring the server up in the meantime, start the services without waiting for
  `migrate`. Self-host:
  `docker compose up -d --no-deps processor web realtime cron admin`. Tenant stack:
  `docker compose up --no-deps processor-permissions`, then
  `docker compose up -d --no-deps processor web realtime cron`.

On a tenant stack, add its usual `-p`, `-f` and `--env-file` options to these
commands. The rest of this section is for running it by hand, where any failed
account makes the exit code 1.

**Where to run it.** On the migrate image or any host with the repository,
with the production environment's **`DATABASE_URL` and `ENCRYPTION_KEY`**
both set. `ENCRYPTION_KEY` is not optional: provisioning decrypts each user's
email and name to record them as the actor of the agents' `create` entries.
Without the key the script stops before changing any account. With a wrong key
that decryption fails and is swallowed: the entries are written as
`unknown@system`, and the activity log is hash-chained so those rows cannot be
corrected afterwards. A clean exit does not prove the key was the right one.

```bash
bun scripts/backfill-imago-agents.ts --dry-run          # reports who is missing what, writes nothing
bun scripts/backfill-imago-agents.ts --batch-size 100   # the real run; --limit N caps the users
```

By hand, do the `--dry-run` first and read its counts (`missing a Home drive`,
`missing at least one agent`, `agent pages missing`). The dry run's `of which
own no drive` line counts the users who will get the "Getting Started" seed.

For each user without a Home drive it calls `provisionHomeDriveIfNeeded` (the
sign-in path, so the drive gets its subdomain, starter skills and Memory pages;
a user who owns no drive at all also gets the "Getting Started" folder), then
`provisionImagoAgents` for every user missing an agent, recreating deleted or
trashed agent pages. For users from before Imago became one agent, it also moves
the retired Imago Planner and Imago Researcher pages to the trash, with the pages
under them.

**Drive grants.** Imago reaches what its user can reach, so it needs no drive
membership. The run gives it none, and removes the memberships an earlier release
gave a user's Imago pages in their drives. The owner's agents then no longer show
in those drives' member lists.

**Contention.** Each user's provisioning writes its activity under the
activity log's single global advisory lock, held until that user's transaction
commits. Live writers of activity (page edits, sign-ins) queue behind it for
that moment, so run it **off-peak**, and lower `--batch-size` (e.g. 25) if
activity writes slow down while it runs.

Safe to re-run and safe beside live sign-ins: the work list is re-derived each
run, and both provisioners take the sign-in path's user-row lock. Output names
users by id only, and a failure prints only its error class and SQLSTATE (never
message text, which can carry row values).

**Expected result.** The summary of a full run ends with

```
  still missing a Home drive:    0
  still missing an agent:        0
```

Both must be 0. Any failed user makes the exit code 1 and is listed by id —
re-run to retry, and record the final counts.

---

## Starter skills for existing users (migration `0246_sticky_venus`)

`0246_sticky_venus` adds `users.starterSkillsInstalledAt`. New signups get the
starter skills during `provisionHomeDriveIfNeeded`, but that path only runs when
a Home drive is **created** — a user who already has one never passes through it
again. Without the step below, every pre-existing user's Home drive stays
without starter skills permanently, and nothing surfaces that.

Run once, after migrating:

```bash
bun scripts/backfill-starter-skills.ts --dry-run   # reports what it would do
bun scripts/backfill-starter-skills.ts
```

Safe to re-run: `installStarterSkills` no-ops on any user already stamped with
`users.starterSkillsInstalledAt`, so a partial run can simply be run again, and
a starter a user deleted in the meantime is never resurrected.

The script walks users in batches and reports `scanned` / `installed` /
`skippedCollision` / `alreadyStamped` / `unstampedRemaining` / `failed`. A
non-zero `failed` is safe to retry; `unstampedRemaining` counts users with no
Home drive yet, who will get theirs at provisioning.
