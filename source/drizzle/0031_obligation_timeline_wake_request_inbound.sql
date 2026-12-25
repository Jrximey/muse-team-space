ALTER TABLE reply_obligations ADD COLUMN wake_at integer;
--> statement-breakpoint
ALTER TABLE reply_obligations ADD COLUMN request_started_at integer;
--> statement-breakpoint
ALTER TABLE reply_obligations ADD COLUMN request_ended_at integer;
--> statement-breakpoint
ALTER TABLE reply_obligations ADD COLUMN reply_inbound_at integer;
