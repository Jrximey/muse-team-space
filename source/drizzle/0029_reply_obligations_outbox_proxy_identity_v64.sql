ALTER TABLE chat_messages ADD COLUMN speaker_member_key TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN auth_actor_key TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN delegation_kind TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN source_message_id INTEGER;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN obligation_id INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_obligation_id_unique ON chat_messages (obligation_id) WHERE obligation_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS reply_obligations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id TEXT NOT NULL,
  source_message_id INTEGER NOT NULL,
  member_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'required',
  state TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0,
  formal_message_id TEXT,
  reply_message_id INTEGER,
  formal_accepted_at INTEGER,
  formal_reply_received_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS reply_obligations_unique_key ON reply_obligations (space_id, source_message_id, member_key, kind);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reply_obligations_state_idx ON reply_obligations (state, lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS chat_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'pending',
  chat_message_id INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '汇报',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
