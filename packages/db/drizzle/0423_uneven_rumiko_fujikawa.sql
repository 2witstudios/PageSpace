CREATE TABLE "machine_activity" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"machine" text NOT NULL,
	"holderKind" text NOT NULL,
	"holderId" text NOT NULL,
	"driveId" text,
	"userId" text NOT NULL,
	"orgId" text,
	"accrual" boolean DEFAULT false NOT NULL,
	"startedAt" timestamp with time zone NOT NULL,
	"lastSeenAt" timestamp with time zone NOT NULL,
	"settledThrough" timestamp with time zone,
	"holdId" text,
	"heldAt" timestamp with time zone,
	"triedAt" timestamp with time zone,
	"settledAt" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD COLUMN "inFlight" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "machine_activity" ADD CONSTRAINT "machine_activity_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_activity" ADD CONSTRAINT "machine_activity_orgId_organizations_id_fk" FOREIGN KEY ("orgId") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "machine_activity_machine_kind_idx" ON "machine_activity" USING btree ("machine","kind","lastSeenAt");--> statement-breakpoint
CREATE INDEX "machine_activity_unsettled_idx" ON "machine_activity" USING btree ("startedAt") WHERE "machine_activity"."settledAt" IS NULL;--> statement-breakpoint
CREATE INDEX "machine_activity_settled_idx" ON "machine_activity" USING btree ("settledAt") WHERE "machine_activity"."settledAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "machine_activity_user_idx" ON "machine_activity" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "machine_activity_org_idx" ON "machine_activity" USING btree ("orgId");