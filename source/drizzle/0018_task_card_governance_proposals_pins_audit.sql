ALTER TABLE task_tickets ADD COLUMN proposal_by text;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN proposal_reason text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN proposal_kind text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN proposal_target_id integer;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN needs_boss_approval integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN pin_source text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN pinned_by text;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN boss_pinned integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN lock_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN client_msg_id text;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN blocked_since integer;
--> statement-breakpoint
ALTER TABLE task_tickets ADD COLUMN due_at integer;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN main_card_id integer;
--> statement-breakpoint
ALTER TABLE ticket_events ADD COLUMN before_json text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE ticket_events ADD COLUMN after_json text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE ticket_events ADD COLUMN reason text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE ticket_events ADD COLUMN client_msg_id text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS card_favorites (
  id integer PRIMARY KEY AUTOINCREMENT,
  member_key text NOT NULL,
  ticket_id integer NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS card_favorites_member_ticket ON card_favorites (member_key, ticket_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS task_tickets_client_msg ON task_tickets (client_msg_id) WHERE client_msg_id IS NOT NULL;
