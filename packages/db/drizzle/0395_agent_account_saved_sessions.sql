ALTER TABLE "agent_accounts" ADD COLUMN "loginAccountId" text;--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD COLUMN "sessionUserId" text;--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD COLUMN "sessionExpiresAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD COLUMN "sessionPolicy" jsonb;--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD CONSTRAINT "agent_accounts_loginAccountId_agent_accounts_id_fk" FOREIGN KEY ("loginAccountId") REFERENCES "public"."agent_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD CONSTRAINT "agent_accounts_sessionUserId_users_id_fk" FOREIGN KEY ("sessionUserId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_accounts_login_account_id_idx" ON "agent_accounts" USING btree ("loginAccountId");--> statement-breakpoint
ALTER TABLE "agent_accounts" ADD CONSTRAINT "agent_accounts_saved_session_chk" CHECK (("agent_accounts"."loginAccountId" IS NULL AND "agent_accounts"."sessionUserId" IS NULL AND "agent_accounts"."sessionExpiresAt" IS NULL) OR "agent_accounts"."kind" = 'session');