-- 系统灰条改系统身份,不再冒充主人;删其逐人待送达(催办生催办)
UPDATE chat_messages SET sender_key = 'system', by_name = '系统', by_delegate = 'agent', by_source = 'system' WHERE origin = 'sync';
--> statement-breakpoint
DELETE FROM chat_deliveries WHERE message_id IN (SELECT id FROM chat_messages WHERE origin = 'sync');
--> statement-breakpoint
-- 历史回填假已读清理:read_at 与消息创建时间毫秒完全相等的是回填造的,降为已送达
UPDATE chat_deliveries SET status = '已送达', read_at = NULL
WHERE status = '已读' AND read_at IS NOT NULL
  AND read_at = (SELECT created_at FROM chat_messages WHERE chat_messages.id = chat_deliveries.message_id);
--> statement-breakpoint
-- 未激活真人(小红 本人从未打开空间)的待送达清掉,不再被催办;激活后新消息自动生成
DELETE FROM chat_deliveries WHERE status != '已读'
  AND member_key IN (SELECT key FROM members WHERE kind = '真人' AND key != 'boss' AND last_seen_at IS NULL);
