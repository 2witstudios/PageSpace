CREATE TABLE "task_dependencies" (
	"taskId" text NOT NULL,
	"prerequisiteId" text NOT NULL,
	CONSTRAINT "task_dependencies_taskId_prerequisiteId_pk" PRIMARY KEY("taskId","prerequisiteId"),
	CONSTRAINT "task_dependencies_distinct_tasks" CHECK ("task_dependencies"."taskId" <> "task_dependencies"."prerequisiteId")
);
--> statement-breakpoint
CREATE TABLE "task_placements" (
	"taskId" text NOT NULL,
	"listPageId" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_placements_listPageId_taskId_pk" PRIMARY KEY("listPageId","taskId")
);
--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_taskId_task_items_id_fk" FOREIGN KEY ("taskId") REFERENCES "public"."task_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_prerequisiteId_task_items_id_fk" FOREIGN KEY ("prerequisiteId") REFERENCES "public"."task_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_taskId_task_items_id_fk" FOREIGN KEY ("taskId") REFERENCES "public"."task_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_listPageId_pages_id_fk" FOREIGN KEY ("listPageId") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_dependencies_prerequisite_id_idx" ON "task_dependencies" USING btree ("prerequisiteId");--> statement-breakpoint
CREATE INDEX "task_placements_task_id_idx" ON "task_placements" USING btree ("taskId");