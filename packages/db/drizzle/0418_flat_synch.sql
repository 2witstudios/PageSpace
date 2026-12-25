-- The constraint at the end is generated. The block before it is added by hand, because the constraint cannot be created
-- while a summary names a chat that no longer has a row.
--
-- It deletes exactly those summaries. A chat that still exists, in use or in the trash, has a row in "conversations", so
-- its summary does not match the delete. Both tables are locked against writes first, so no chat or summary can appear
-- or go between the count, the delete and the constraint (the constraint itself takes the same locks). The block then
-- counts the summaries that have a chat again, and stops the migration, undoing everything, if one is missing.
--
-- While the locks wait for a transaction that is still writing, every new write to a chat waits behind them. So they
-- wait 15 seconds at most: after that the migration fails with nothing changed, and can be run again.
DO $$
DECLARE
  total integer;
  with_chat integer;
  with_chat_after integer;
  removed integer;
  lock_timeout_before text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '15s';
  LOCK TABLE "conversations", "conversation_compactions" IN SHARE ROW EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', lock_timeout_before, true);

  SELECT count(*) INTO total FROM "conversation_compactions";
  SELECT count(*) INTO with_chat FROM "conversation_compactions" s JOIN "conversations" c ON c."id" = s."conversation_id";

  DELETE FROM "conversation_compactions" s
   WHERE NOT EXISTS (SELECT 1 FROM "conversations" c WHERE c."id" = s."conversation_id");
  GET DIAGNOSTICS removed = ROW_COUNT;

  SELECT count(*) INTO with_chat_after FROM "conversation_compactions" s JOIN "conversations" c ON c."id" = s."conversation_id";

  IF with_chat_after <> with_chat OR removed <> total - with_chat THEN
    RAISE EXCEPTION 'conversation_compactions clean-up (0418): expected to keep % and remove %, but kept % and removed %. Nothing was changed.',
      with_chat, total - with_chat, with_chat_after, removed;
  END IF;

  RAISE NOTICE 'conversation_compactions clean-up (0418): kept %, removed %.', with_chat, removed;
END $$;--> statement-breakpoint
ALTER TABLE "conversation_compactions" ADD CONSTRAINT "conversation_compactions_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
