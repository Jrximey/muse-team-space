ALTER TABLE task_tickets ADD COLUMN project_id integer;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN is_primary integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN need_boss integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE interrupts SET status = '已建卡' WHERE status = '已建票';
