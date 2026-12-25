CREATE TABLE `note_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticket_id` integer,
	`project_id` integer,
	`source_kind` text DEFAULT '独立备注' NOT NULL,
	`body` text NOT NULL,
	`author_key` text DEFAULT 'boss' NOT NULL,
	`owner_key` text DEFAULT 'lead' NOT NULL,
	`supervisor_key` text DEFAULT 'lead' NOT NULL,
	`status` text DEFAULT '待理解' NOT NULL,
	`resolution` text DEFAULT '' NOT NULL,
	`resolved_by` text,
	`resolved_at` integer,
	`remind_count` integer DEFAULT 0 NOT NULL,
	`last_reminded_at` integer,
	`client_msg_id` text,
	`by_owner` integer DEFAULT 0 NOT NULL,
	`by_muse` text,
	`by_name` text,
	`by_source` text,
	`by_delegate` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `note_tasks_ticket_idx` ON `note_tasks` (`ticket_id`);
--> statement-breakpoint
CREATE INDEX `note_tasks_status_idx` ON `note_tasks` (`status`);
