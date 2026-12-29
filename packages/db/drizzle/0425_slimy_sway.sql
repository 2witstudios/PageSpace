-- destructive-migration-ack: widens a backup file's size to bigint, which every stored value
-- fits. This header is the only hand-added content; the statement is drizzle-diffed.
ALTER TABLE "drive_backup_files" ALTER COLUMN "sizeBytes" SET DATA TYPE bigint;