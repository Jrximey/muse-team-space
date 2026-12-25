CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT '共识',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  source_message_id INTEGER,
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
