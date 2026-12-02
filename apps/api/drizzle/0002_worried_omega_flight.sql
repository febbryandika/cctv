ALTER TABLE "cameras" ALTER COLUMN "rtsp_sub" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "cameras" ADD COLUMN "record_delete_after" text;