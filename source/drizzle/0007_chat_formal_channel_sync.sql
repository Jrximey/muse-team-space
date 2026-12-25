ALTER TABLE chat_messages ADD COLUMN source_key TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN formal_forwarded INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_source_key_unique ON chat_messages (source_key);
