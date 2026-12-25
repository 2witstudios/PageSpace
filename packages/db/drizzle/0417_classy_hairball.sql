CREATE TABLE "published_not_found_files" (
	"prefix" text PRIMARY KEY NOT NULL,
	"drive_id" text NOT NULL,
	"page_id" text,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "published_not_found_files" ADD CONSTRAINT "published_not_found_files_drive_id_drives_id_fk" FOREIGN KEY ("drive_id") REFERENCES "public"."drives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "published_not_found_files_drive_id_idx" ON "published_not_found_files" USING btree ("drive_id");--> statement-breakpoint
CREATE INDEX "published_not_found_files_page_id_idx" ON "published_not_found_files" USING btree ("page_id");