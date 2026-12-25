UPDATE shares SET owner_key = 'lead' WHERE title LIKE '%主人推荐%';
--> statement-breakpoint
UPDATE shares SET owner_key = 'peer1-muse' WHERE title LIKE '%小红 推荐%';
