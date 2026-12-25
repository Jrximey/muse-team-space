-- 历史误催标作废:消息#58 小助手其实已认领并回复,旧看门狗把「已回未标已读」误报成未已读
UPDATE chat_messages SET body = '【已作废·系统误报】' || body
WHERE origin = 'sync' AND body LIKE '升级催办:消息#58%小助手未已读%' AND body NOT LIKE '【已作废%';
