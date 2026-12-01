CREATE TABLE "agent_dreams" (
	"id" text PRIMARY KEY NOT NULL,
	"agentPageId" text NOT NULL,
	"userId" text NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"windowStart" timestamp,
	"startedAt" timestamp DEFAULT now() NOT NULL,
	"finishedAt" timestamp,
	"journalPageId" text,
	"memoryPageId" text,
	"orgIds" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"usage" jsonb,
	"followUps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checkInConversationId" text,
	"error" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "agent_dreams_trigger_chk" CHECK ("agent_dreams"."trigger" IN ('scheduled', 'manual')),
	CONSTRAINT "agent_dreams_status_chk" CHECK ("agent_dreams"."status" IN ('running', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "dreamEnabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_builtin_agents" ADD COLUMN "toolsVersion" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_dreams" ADD CONSTRAINT "agent_dreams_agentPageId_pages_id_fk" FOREIGN KEY ("agentPageId") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_dreams" ADD CONSTRAINT "agent_dreams_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_dreams" ADD CONSTRAINT "agent_dreams_journalPageId_pages_id_fk" FOREIGN KEY ("journalPageId") REFERENCES "public"."pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_dreams" ADD CONSTRAINT "agent_dreams_memoryPageId_pages_id_fk" FOREIGN KEY ("memoryPageId") REFERENCES "public"."pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_dreams" ADD CONSTRAINT "agent_dreams_checkInConversationId_conversations_id_fk" FOREIGN KEY ("checkInConversationId") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_dreams_agent_started_idx" ON "agent_dreams" USING btree ("agentPageId","startedAt");--> statement-breakpoint
CREATE INDEX "agent_dreams_user_started_idx" ON "agent_dreams" USING btree ("userId","startedAt");--> statement-breakpoint
CREATE INDEX "agent_dreams_journal_page_idx" ON "agent_dreams" USING btree ("journalPageId");--> statement-breakpoint
CREATE INDEX "agent_dreams_memory_page_idx" ON "agent_dreams" USING btree ("memoryPageId");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_dreams_one_running_per_agent_idx" ON "agent_dreams" USING btree ("agentPageId") WHERE "agent_dreams"."status" = 'running';