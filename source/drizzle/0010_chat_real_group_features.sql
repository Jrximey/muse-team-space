ALTER TABLE chat_messages ADD COLUMN recalled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN reactions TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN attachment_key TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN attachment_name TEXT;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN attachment_mime TEXT;
--> statement-breakpoint
CREATE TABLE chat_read_state (
  side TEXT PRIMARY KEY,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE shares ADD COLUMN favorite_owner INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE shares ADD COLUMN favorite_peer INTEGER NOT NULL DEFAULT 0;
