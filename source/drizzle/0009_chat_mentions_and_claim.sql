ALTER TABLE chat_messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN claimed_by TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN claimed_at INTEGER;
