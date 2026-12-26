-- The four constraint statements are generated. The block before them is added by hand, because the constraints cannot be
-- created while a chat is on no page, and a plain "violated by some row" would not say what to do about it.
--
-- It moves nothing and removes no chat. What it removes is empty: a summary of the old kind without a word in it, which
-- marks that the chat had none. If a chat on no page is left, or a summary of the old kind that does hold text, it stops
-- the migration with nothing changed. Moving the chats (scripts/move-global-conversations.ts) puts both right.
--
-- Both tables are locked first, as the constraints need them, so nothing can be written between the look and the
-- constraints. While the lock waits for a transaction that is still open, every chat waits behind it. So it waits
-- 15 seconds at most: after that the migration fails with nothing changed, and can be run again.
DO $$
DECLARE
  chats integer;
  summaries integer;
  removed integer;
  lock_timeout_before text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '15s';
  LOCK TABLE "conversations", "conversation_compactions" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', lock_timeout_before, true);

  SELECT count(*) INTO chats FROM "conversations" WHERE "type" = 'global';
  SELECT count(*) INTO summaries FROM "conversation_compactions" WHERE "source" = 'global' AND "summary" <> '';

  IF chats > 0 OR summaries > 0 THEN
    RAISE EXCEPTION 'Moving chats stopped: % chat(s) are on no page, and % summary(ies) were stored for such a chat. This migration needs both to be 0 and changed nothing. To move them, stop the app, set ENCRYPTION_KEY to the one the app uses, and run from the repository root: MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate. Where CHATS_MOVED_BY_HAND is set, run scripts/move-global-conversations.ts instead. See "Chats move onto the Imago page" in infrastructure/UPGRADE.md.', chats, summaries;
  END IF;

  DELETE FROM "conversation_compactions" WHERE "source" = 'global';
  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE 'Chats are all on a page (0422): removed % empty summary(ies) of the old kind.', removed;
END $$;--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_global_context_null_chk";--> statement-breakpoint
ALTER TABLE "conversation_compactions" DROP CONSTRAINT "conversation_compactions_source_chk";--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_not_global_chk" CHECK ("conversations"."type" <> 'global');--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_source_chk" CHECK ("conversation_compactions"."source" = 'page');
