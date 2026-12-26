-- The four constraint statements are generated. The block before them is added by hand, because the constraints cannot be
-- created while a chat is on no page, and a plain "violated by some row" would not say what to do about it.
--
-- It moves nothing and removes no chat: if one on no page is left, it stops the migration with nothing changed. Once there
-- is none, every summary of the old kind belongs to a chat on a page or an API chat. Those read only the summary of their
-- own kind, so the old ones are removed, whatever they hold. The messages they were made from stay.
--
-- Both tables are locked first, as the constraints need them, so nothing can be written between the look and the
-- constraints. While a lock waits for a transaction that is still open, every chat waits behind it. So one try waits
-- 2 seconds per table, 4 at most, which is less than the 5 seconds a request of the app waits. A failed try gives both
-- locks back (its block is a subtransaction), and holds none in the pause before the next. After five tries, half a
-- minute at most, the migration fails with nothing changed, and can be run again.
--
-- The messages begin with a % for one of their words, so that this text, which is printed with the error, does not look
-- like the message itself to whoever searches the output for it.
DO $$
DECLARE
  chats integer;
  removed integer;
  lock_timeout_before text := current_setting('lock_timeout');
BEGIN
  FOR try IN 1..5 LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      LOCK TABLE "conversations", "conversation_compactions" IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF try = 5 THEN
        RAISE EXCEPTION 'Moving % stopped: the tables of the chats are in use, by a backup that is still running or by the app. Nothing was changed by this migration. Wait until the backup has finished, or stop the app, and run the upgrade again. See "Chats move onto the Imago page" in infrastructure/UPGRADE.md.', 'chats'
          USING ERRCODE = 'lock_not_available';
      END IF;
    END;
    PERFORM pg_sleep(3);
  END LOOP;
  PERFORM set_config('lock_timeout', lock_timeout_before, true);

  SELECT count(*) INTO chats FROM "conversations" WHERE "type" = 'global';
  IF chats > 0 THEN
    RAISE EXCEPTION 'Moving % stopped: % chat(s) are on no page. This migration needs that to be 0 and changed nothing. To move them, stop the app, set ENCRYPTION_KEY to the one the app uses, and run from the repository root: MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate. Where CHATS_MOVED_BY_HAND is set, run scripts/move-global-conversations.ts instead. See "Chats move onto the Imago page" in infrastructure/UPGRADE.md.', 'chats', chats;
  END IF;

  DELETE FROM "conversation_compactions" WHERE "source" = 'global';
  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE 'Chats are all on a page (0422): removed % summary(ies) of the old kind, which nothing reads.', removed;
END $$;--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_global_context_null_chk";--> statement-breakpoint
ALTER TABLE "conversation_compactions" DROP CONSTRAINT "conversation_compactions_source_chk";--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_not_global_chk" CHECK ("conversations"."type" <> 'global');--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_source_chk" CHECK ("conversation_compactions"."source" = 'page');
