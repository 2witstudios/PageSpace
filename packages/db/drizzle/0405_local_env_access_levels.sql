ALTER TABLE "drive_env_approvals" DROP CONSTRAINT "drive_env_approvals_scope_check";--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD COLUMN "accessLevel" text;--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD COLUMN "effectiveAccessLevel" text;--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD COLUMN "agentExceptions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD CONSTRAINT "drive_env_local_access_level_check" CHECK ("drive_env_local"."accessLevel" IS NULL OR "drive_env_local"."accessLevel" IN ('files_only', 'ask_me', 'full_access'));--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD CONSTRAINT "drive_env_local_effective_access_level_check" CHECK ("drive_env_local"."effectiveAccessLevel" IS NULL OR "drive_env_local"."effectiveAccessLevel" IN ('files_only', 'ask_me', 'full_access'));--> statement-breakpoint
ALTER TABLE "drive_env_local" ADD CONSTRAINT "drive_env_local_agent_exceptions_check" CHECK (jsonb_typeof("drive_env_local"."agentExceptions") = 'array');--> statement-breakpoint
ALTER TABLE "drive_env_approvals" ADD CONSTRAINT "drive_env_approvals_scope_check" CHECK ("drive_env_approvals"."scope" IN ('chat', 'session', '30d', 'until_revoked'));