ALTER TABLE task_tickets ADD COLUMN acceptance_evidence text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN pass_condition text NOT NULL DEFAULT '';
