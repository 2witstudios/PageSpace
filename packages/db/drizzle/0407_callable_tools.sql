CREATE TABLE "callable_tool_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"tool_id" text NOT NULL,
	"version" integer NOT NULL,
	"runtime" text NOT NULL,
	"code" text NOT NULL,
	"code_sha256" text NOT NULL,
	"input_schema" jsonb NOT NULL,
	"source_page_id" text,
	"published_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "callable_tool_versions_tool_version" UNIQUE("tool_id","version"),
	CONSTRAINT "callable_tool_versions_runtime_chk" CHECK ("callable_tool_versions"."runtime" IN ('python', 'node', 'bash'))
);
--> statement-breakpoint
CREATE TABLE "callable_tools" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"drive_id" text,
	"created_by_id" text,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"source_page_id" text,
	"environment_id" text,
	"timeout_ms" integer,
	"current_version" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"run_count" integer DEFAULT 0 NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_run_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "callable_tools_user_name" UNIQUE("user_id","name"),
	CONSTRAINT "callable_tools_drive_name" UNIQUE("drive_id","name"),
	CONSTRAINT "callable_tools_scope_chk" CHECK (("callable_tools"."user_id" IS NOT NULL AND "callable_tools"."drive_id" IS NULL) OR ("callable_tools"."user_id" IS NULL AND "callable_tools"."drive_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "callable_tool_versions" ADD CONSTRAINT "callable_tool_versions_tool_id_callable_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."callable_tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callable_tool_versions" ADD CONSTRAINT "callable_tool_versions_published_by_id_users_id_fk" FOREIGN KEY ("published_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callable_tools" ADD CONSTRAINT "callable_tools_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callable_tools" ADD CONSTRAINT "callable_tools_drive_id_drives_id_fk" FOREIGN KEY ("drive_id") REFERENCES "public"."drives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callable_tools" ADD CONSTRAINT "callable_tools_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callable_tools" ADD CONSTRAINT "callable_tools_source_page_id_pages_id_fk" FOREIGN KEY ("source_page_id") REFERENCES "public"."pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "callable_tools_user_id_idx" ON "callable_tools" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "callable_tools_drive_id_idx" ON "callable_tools" USING btree ("drive_id");