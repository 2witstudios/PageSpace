ALTER TABLE "pending_uploads" ADD COLUMN "status" text DEFAULT 'uploading' NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "target" jsonb;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "storageUploadId" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "filename" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "mimeType" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "scopedTokenId" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "payerUserId" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "payerOrgId" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "proof" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "contentHash" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "detectedMimeType" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "unownedCopy" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "heartbeatAt" timestamp;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "resultId" text;--> statement-breakpoint
ALTER TABLE "pending_uploads" ADD COLUMN "error" text;--> statement-breakpoint
CREATE INDEX "pending_uploads_payer_user_idx" ON "pending_uploads" USING btree ("payerUserId");--> statement-breakpoint
CREATE INDEX "pending_uploads_payer_org_idx" ON "pending_uploads" USING btree ("payerOrgId");