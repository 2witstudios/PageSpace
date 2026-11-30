CREATE TABLE "model_key_cleanup_refs" (
	"account_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "model_key_cleanup_refs_created_idx" ON "model_key_cleanup_refs" USING btree ("created_at","account_id");