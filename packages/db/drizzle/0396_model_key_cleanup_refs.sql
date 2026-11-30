CREATE TABLE "model_key_cleanup_refs" (
	"account_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fenced_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "model_key_cleanup_refs_recorded_idx" ON "model_key_cleanup_refs" USING btree ("recorded_at","account_id");