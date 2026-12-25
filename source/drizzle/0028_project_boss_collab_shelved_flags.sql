ALTER TABLE projects ADD COLUMN boss_collab INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN shelved INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE projects SET boss_collab = 1 WHERE title LIKE '%壁纸%' OR title LIKE '%群聊可读性%' OR title LIKE '%群聊乱冲突%';
