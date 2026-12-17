ALTER TABLE "pages" ADD COLUMN "enabledSkills" jsonb;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "pinnedSkills" jsonb DEFAULT '[]'::jsonb NOT NULL;