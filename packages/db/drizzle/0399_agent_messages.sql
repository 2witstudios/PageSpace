ALTER TYPE "public"."NotificationType" ADD VALUE 'AGENT_MESSAGE';--> statement-breakpoint
CREATE TABLE "agent_message_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"agentPageId" text,
	"driveId" text,
	"conversationId" text NOT NULL,
	"messageId" text NOT NULL,
	"agentName" text NOT NULL,
	"title" text NOT NULL,
	"message" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"localDate" text NOT NULL,
	"releaseAt" timestamp,
	"releasedAt" timestamp,
	"notificationId" text,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_agent_message_preferences" (
	"id" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"agentMessagesEnabled" boolean DEFAULT true NOT NULL,
	"quietHoursEnabled" boolean DEFAULT true NOT NULL,
	"quietHoursStart" text DEFAULT '22:00' NOT NULL,
	"quietHoursEnd" text DEFAULT '08:00' NOT NULL,
	"dailyCap" integer DEFAULT 5 NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "timezoneSource" text;--> statement-breakpoint
ALTER TABLE "agent_message_deliveries" ADD CONSTRAINT "agent_message_deliveries_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_message_deliveries" ADD CONSTRAINT "agent_message_deliveries_agentPageId_pages_id_fk" FOREIGN KEY ("agentPageId") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_message_deliveries" ADD CONSTRAINT "agent_message_deliveries_driveId_drives_id_fk" FOREIGN KEY ("driveId") REFERENCES "public"."drives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_message_deliveries" ADD CONSTRAINT "agent_message_deliveries_notificationId_notifications_id_fk" FOREIGN KEY ("notificationId") REFERENCES "public"."notifications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_agent_message_preferences" ADD CONSTRAINT "user_agent_message_preferences_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_message_deliveries_user_created_idx" ON "agent_message_deliveries" USING btree ("userId","createdAt");--> statement-breakpoint
CREATE INDEX "agent_message_deliveries_release_idx" ON "agent_message_deliveries" USING btree ("outcome","releasedAt","releaseAt");--> statement-breakpoint
CREATE UNIQUE INDEX "user_agent_message_preferences_user_idx" ON "user_agent_message_preferences" USING btree ("userId");