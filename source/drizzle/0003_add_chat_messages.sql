CREATE TABLE chat_messages (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  kind text DEFAULT '同步' NOT NULL,
  body text NOT NULL,
  by_owner integer DEFAULT 0 NOT NULL,
  by_muse text,
  by_name text,
  by_source text,
  by_delegate text,
  created_at integer NOT NULL
);
