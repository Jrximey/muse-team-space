ALTER TABLE chat_messages ADD COLUMN mode text DEFAULT '指挥官派活' NOT NULL;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN round integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN turn_status text DEFAULT '进行中' NOT NULL;
