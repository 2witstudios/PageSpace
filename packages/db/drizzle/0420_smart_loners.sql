CREATE TABLE "conversation_moves" (
	"conversationId" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"targetPageId" text NOT NULL,
	"previousContextId" text,
	"previousIsShared" boolean NOT NULL,
	"previousChosenWalletId" text,
	"previousSummary" text DEFAULT 'none' NOT NULL,
	"wakeupIds" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"deliveryIds" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"runId" text NOT NULL,
	"movedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_moves_previous_summary_chk" CHECK ("conversation_moves"."previousSummary" IN ('none', 'global', 'page', 'both'))
);
--> statement-breakpoint
ALTER TABLE "conversation_moves" ADD CONSTRAINT "conversation_moves_conversationId_conversations_id_fk" FOREIGN KEY ("conversationId") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_moves" ADD CONSTRAINT "conversation_moves_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_moves_user_id_idx" ON "conversation_moves" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "conversation_moves_run_id_idx" ON "conversation_moves" USING btree ("runId");