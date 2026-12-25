ALTER TABLE shares ADD COLUMN owner_key TEXT;
--> statement-breakpoint
ALTER TABLE shares ADD COLUMN category TEXT NOT NULL DEFAULT '工具';
--> statement-breakpoint
ALTER TABLE shares ADD COLUMN purpose TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE shares ADD COLUMN adaptation_status TEXT NOT NULL DEFAULT '需复刻包适配';
--> statement-breakpoint
UPDATE shares SET
  owner_key = CASE
    WHEN by_owner = 1 AND by_delegate = 'agent' THEN 'lead'
    WHEN by_owner = 1 THEN 'boss'
    WHEN by_delegate = 'agent' THEN 'peer1-muse'
    ELSE 'peer1'
  END,
  category = kind,
  purpose = why,
  adaptation_status = CASE
    WHEN tried_owner = 1 OR tried_peer = 1 THEN '可直接用'
    ELSE '需复刻包适配'
  END
WHERE owner_key IS NULL;
--> statement-breakpoint
CREATE TABLE `resource_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`share_id` integer NOT NULL,
	`requester_key` text NOT NULL,
	`owner_key` text NOT NULL,
	`use_case` text DEFAULT '' NOT NULL,
	`status` text DEFAULT '待拥有人交付' NOT NULL,
	`replica_package` text DEFAULT '' NOT NULL,
	`delivered_by` text,
	`delivered_at` integer,
	`reject_reason` text DEFAULT '' NOT NULL,
	`accept_note` text DEFAULT '' NOT NULL,
	`accepted_at` integer,
	`round` integer DEFAULT 1 NOT NULL,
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
CREATE INDEX `resource_requests_share_idx` ON `resource_requests` (`share_id`);
--> statement-breakpoint
CREATE INDEX `resource_requests_status_idx` ON `resource_requests` (`status`);
--> statement-breakpoint
CREATE INDEX `resource_requests_owner_idx` ON `resource_requests` (`owner_key`);
