ALTER TABLE chat_messages ADD COLUMN msg_uid TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN seq INTEGER;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN content_hash TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN dedupe_key TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN rules_ack_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN rules_ack_at INTEGER;
--> statement-breakpoint
UPDATE chat_messages SET seq = id, msg_uid = 'legacy-' || id WHERE seq IS NULL;
--> statement-breakpoint
UPDATE chat_messages SET dedupe_key = CASE
  WHEN client_msg_id IS NOT NULL THEN 'nonce:' || COALESCE(sender_key, 'unknown') || ':' || client_msg_id
  WHEN source_key IS NOT NULL THEN 'source:' || source_key
  ELSE 'legacy:' || id
END WHERE dedupe_key IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_msg_uid_unique ON chat_messages (msg_uid) WHERE msg_uid IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_seq_unique ON chat_messages (seq) WHERE seq IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_dedupe_key_unique ON chat_messages (dedupe_key) WHERE dedupe_key IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER chat_messages_seq_fill AFTER INSERT ON chat_messages
WHEN NEW.seq IS NULL
BEGIN
  UPDATE chat_messages SET seq = NEW.id WHERE id = NEW.id;
END;
