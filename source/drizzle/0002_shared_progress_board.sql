DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  next_step TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE project_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  tried_owner INTEGER NOT NULL DEFAULT 0,
  tried_peer INTEGER NOT NULL DEFAULT 0,
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  slots TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT '待确认',
  chosen_slot TEXT,
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
