ALTER TABLE reply_obligations ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 64;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN wei_acceptance_status TEXT NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN boss_phone_acceptance_status TEXT NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN acceptance_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE reply_obligations SET state = 'cancelled_policy_change', updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE member_key IN ('peer1', 'peer2', 'boss') AND state != 'published';
