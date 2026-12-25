ALTER TABLE members ADD COLUMN muse_id TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN identity_bound_at INTEGER;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN forward_target_keys TEXT;
--> statement-breakpoint
UPDATE members SET muse_id = 'muse1u3aau9fnvnusnqhswcqrrycytrd0hn4uawfn8y64mlrvwl0htp7q029xes', identity_bound_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE key IN ('peer1', 'peer1-muse') AND muse_id IS NULL;
--> statement-breakpoint
UPDATE members SET muse_id = 'muse1085uxpsz9tv5j6j6fpv2c3at36qtnjj0jqh9gzaeyr7wj3c2revq4mympz', identity_bound_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE key IN ('peer2', 'peer2-muse') AND muse_id IS NULL;
--> statement-breakpoint
DELETE FROM chat_deliveries WHERE member_key IN (SELECT key FROM members WHERE status = '试用');
--> statement-breakpoint
CREATE INDEX members_muse_id_idx ON members (muse_id);
--> statement-breakpoint
DROP INDEX IF EXISTS chat_messages_client_msg_id;
--> statement-breakpoint
CREATE UNIQUE INDEX chat_messages_sender_client_msg ON chat_messages (sender_key, client_msg_id) WHERE client_msg_id IS NOT NULL;
