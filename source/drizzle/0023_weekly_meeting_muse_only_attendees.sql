-- v40 主人定:约时间默认只有 Muse 参加。现有周会参会改小助手 +
-- 小红的 Muse,确认状态只保留两个 Muse 原来的(真人确认不冒充
-- Muse 确认,没确认过的 Muse 显示待确认)。
UPDATE meetings
SET attendees = '["lead","peer1-muse"]',
    confirmations = json_object(
      'lead', json_extract(confirmations, '$.lead'),
      'peer1-muse', json_extract(confirmations, '$."peer1-muse"')
    )
WHERE recurrence = '每周' OR title LIKE '%周会%';
