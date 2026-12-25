CREATE TABLE chat_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  member_key TEXT NOT NULL,
  member_name TEXT NOT NULL DEFAULT '',
  side TEXT NOT NULL DEFAULT 'owner',
  status TEXT NOT NULL DEFAULT '待送达',
  mentioned INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  delivered_at INTEGER,
  read_at INTEGER,
  escalated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX chat_deliveries_msg_member ON chat_deliveries (message_id, member_key);
--> statement-breakpoint
CREATE INDEX chat_deliveries_member_status ON chat_deliveries (member_key, status);
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN sender_key TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN client_msg_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_client_msg_id ON chat_messages (client_msg_id);
--> statement-breakpoint
ALTER TABLE members ADD COLUMN muted INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN last_seen_at INTEGER;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN typing_until INTEGER;
--> statement-breakpoint
CREATE TABLE group_info (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '群聊',
  announcement TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
