-- ══════════════════════════════════════════════════════════════════════════
-- IMX-5.0 (epic "Imago everywhere"; ADR 0007 §6 step 2, ADR 0013 §5): every
-- agent_workspaces row gets a drive.
--
-- New global-assistant sessions have been created in their owner's Home drive
-- since IMG-5.1. This moves the rows from before that, whose "driveId" is
-- null, to the same place, then stops a null being written again.
--
--   0. LOCK     — taken up front, because step 3 needs it anyway. Without it a
--      null row that another session has inserted but not yet committed is
--      invisible to steps 1 and 2 and survives (NOT VALID never looks at it),
--      and a write to a backfilled row can deadlock with step 3.
--   1. BACKFILL — each null row to its owner's Home drive. Only null rows are
--      written, and nothing but "driveId" changes on them.
--   2. REFUSE   — any row still null belongs to an owner with no Home drive.
--      Raise instead of skipping it: the migration runs in one transaction, so
--      the backfill rolls back with it and the next run starts clean.
--   3. CHECK    — "driveId" IS NOT NULL, NOT VALID: enforced for every insert
--      and update from here on, without scanning the table under an exclusive
--      lock. `db:generate` emits a plain ADD CONSTRAINT; NOT VALID and the
--      existence guard are hand-added to this new migration (repo convention,
--      precedent 0250 and 0262).
--
-- Re-runnable: a second run finds no null rows and an existing constraint.
--
-- IMX-5.1 validates the check and sets NOT NULL in a LATER release, after
-- production reports zero nulls. Not here: all pending migrations run in one
-- deploy. The queries to run before and after this ships are in
-- docs/2.0-architecture/agent-sessions.md, "Every session has a drive".
-- ══════════════════════════════════════════════════════════════════════════
LOCK TABLE "agent_workspaces" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  moved bigint;
  stuck_rows bigint;
  stuck_owners bigint;
  stuck_sample text;
BEGIN
  -- At most one Home per owner: drives_owner_home_unique.
  UPDATE "agent_workspaces" w
     SET "driveId" = d."id"
    FROM "drives" d
   WHERE w."driveId" IS NULL
     AND d."ownerId" = w."ownerId"
     AND d."kind" = 'HOME';
  GET DIAGNOSTICS moved = ROW_COUNT;

  SELECT count(*), count(DISTINCT "ownerId")
    INTO stuck_rows, stuck_owners
    FROM "agent_workspaces"
   WHERE "driveId" IS NULL;

  IF stuck_rows > 0 THEN
    SELECT string_agg(format('%s (owner %s)', s."id", s."ownerId"), ', ')
      INTO stuck_sample
      FROM (
        SELECT "id", "ownerId" FROM "agent_workspaces"
         WHERE "driveId" IS NULL
         ORDER BY "ownerId", "id"
         LIMIT 20
      ) s;
    RAISE EXCEPTION 'agent_workspaces drive backfill (0411): % agent_workspaces row(s) across % owner(s) have no drive, and their owner has no Home drive. Nothing was changed. Provision the missing Home drives with `bun scripts/backfill-imago-agents.ts`, then run the migrations again. First 20: %',
      stuck_rows, stuck_owners, stuck_sample;
  END IF;

  RAISE NOTICE 'agent_workspaces drive backfill (0411): moved % row(s) to their owner''s Home drive.', moved;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_workspaces_drive_id_not_null_check'
      AND conrelid = 'public.agent_workspaces'::regclass
  ) THEN
    ALTER TABLE "agent_workspaces"
      ADD CONSTRAINT "agent_workspaces_drive_id_not_null_check"
      CHECK ("agent_workspaces"."driveId" IS NOT NULL)
      NOT VALID;
  END IF;
END $$;
