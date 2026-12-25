UPDATE members SET status = '停用', note = '已剔除团队(主人2026-12-25定):遇到问题小助手跟它网页聊,不进群聊必回/参会/派活;历史消息保留。' WHERE key = 'devin';
--> statement-breakpoint
UPDATE reply_obligations SET state = 'cancelled_policy_change', lease_owner = NULL, lease_until = NULL WHERE member_key = 'devin' AND state NOT IN ('published', 'cancelled_policy_change');
--> statement-breakpoint
UPDATE reply_obligations SET state = 'cancelled_policy_change', lease_owner = NULL, lease_until = NULL WHERE state NOT IN ('published', 'cancelled_policy_change') AND source_message_id IN (SELECT id FROM chat_messages WHERE by_delegate = 'agent' AND instr(mentions, '"' || reply_obligations.member_key || '"') = 0);
--> statement-breakpoint
DELETE FROM chat_deliveries WHERE member_key = 'devin' AND status != '已读';
--> statement-breakpoint
UPDATE chat_messages SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = 'devin';
--> statement-breakpoint
UPDATE meetings SET attendees = replace(replace(replace(attendees, ',"devin"', ''), '"devin",', ''), '["devin"]', '[]') WHERE attendees LIKE '%"devin"%';
