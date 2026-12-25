ALTER TABLE project_updates ADD COLUMN kind TEXT NOT NULL DEFAULT '节点';
--> statement-breakpoint
ALTER TABLE project_updates ADD COLUMN label TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE project_updates ADD COLUMN detail TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE project_updates ADD COLUMN progress INTEGER;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'chat';
