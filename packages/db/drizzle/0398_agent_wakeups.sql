CREATE TABLE "agent_wakeups" (
	"id" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"agentPageId" text,
	"conversationId" text NOT NULL,
	"driveId" text,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"fireAt" timestamp,
	"watch" jsonb,
	"expiresAt" timestamp,
	"status" text DEFAULT 'pending' NOT NULL,
	"createdBy" text DEFAULT 'agent' NOT NULL,
	"firedAt" timestamp,
	"error" text,
	"claimedAt" timestamp,
	"deliveryMessageId" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"pendingChanges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pendingOverflow" integer DEFAULT 0 NOT NULL,
	"inflightChanges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"inflightOverflow" integer DEFAULT 0 NOT NULL,
	"fireCount" integer DEFAULT 0 NOT NULL,
	"windowFireCount" integer DEFAULT 0 NOT NULL,
	"windowStartedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_wakeups" ADD CONSTRAINT "agent_wakeups_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_wakeups" ADD CONSTRAINT "agent_wakeups_agentPageId_pages_id_fk" FOREIGN KEY ("agentPageId") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_wakeups" ADD CONSTRAINT "agent_wakeups_conversationId_conversations_id_fk" FOREIGN KEY ("conversationId") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_wakeups" ADD CONSTRAINT "agent_wakeups_driveId_drives_id_fk" FOREIGN KEY ("driveId") REFERENCES "public"."drives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_wakeups_status_fire_at_idx" ON "agent_wakeups" USING btree ("status","fireAt");--> statement-breakpoint
CREATE INDEX "agent_wakeups_agent_page_id_status_idx" ON "agent_wakeups" USING btree ("agentPageId","status");--> statement-breakpoint
CREATE INDEX "agent_wakeups_conversation_id_status_idx" ON "agent_wakeups" USING btree ("conversationId","status");--> statement-breakpoint
CREATE INDEX "agent_wakeups_user_id_status_idx" ON "agent_wakeups" USING btree ("userId","status");--> statement-breakpoint
CREATE INDEX "agent_wakeups_drive_id_kind_status_idx" ON "agent_wakeups" USING btree ("driveId","kind","status");