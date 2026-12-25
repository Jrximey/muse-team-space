ALTER TABLE chat_messages ADD COLUMN forward_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN last_forward_attempt_at INTEGER;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN forwarded_at INTEGER;
