ALTER TABLE meetings ADD COLUMN attendees TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN agenda TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN duration_mins INTEGER NOT NULL DEFAULT 15;
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN recurrence TEXT NOT NULL DEFAULT '不重复';
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN reminder_mins INTEGER NOT NULL DEFAULT 60;
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN confirmations TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE meetings ADD COLUMN reminder_sent_at INTEGER;
--> statement-breakpoint
CREATE TABLE meeting_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  minutes TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '',
  todos TEXT NOT NULL DEFAULT '[]',
  attendees TEXT NOT NULL DEFAULT '[]',
  client_msg_id TEXT,
  by_owner INTEGER NOT NULL DEFAULT 0,
  by_muse TEXT,
  by_name TEXT,
  by_source TEXT,
  by_delegate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX meeting_records_meeting_occurred ON meeting_records (meeting_id, occurred_at);
--> statement-breakpoint
UPDATE meetings SET recurrence = '每周' WHERE title LIKE '%周会%';
