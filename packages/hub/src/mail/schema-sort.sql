-- Sorting mail not from a person (mail/sort.ts, docs/mail.md "Sorting bulk mail"): each bulk message's bucket, the
-- local model's answers and how likely you were to read it. Goes with its message.
CREATE TABLE IF NOT EXISTS mail_sort (
  message_id  TEXT PRIMARY KEY,                 -- mml_
  thread_id   TEXT NOT NULL,
  address     TEXT,                             -- the sender, lower-cased
  bucket      TEXT NOT NULL,                    -- alert | act | record | read | rest
  answers     TEXT,                             -- JSON number[] in SORT_QUESTIONS order; NULL: the model did not answer
  p_read      REAL NOT NULL,                    -- readChance from the sender's mail before it
  sender_n    INTEGER NOT NULL DEFAULT 0,       -- the sender's bulk mail before it
  sender_read INTEGER NOT NULL DEFAULT 0,       -- of that, what you read
  with_body   INTEGER NOT NULL DEFAULT 0,       -- the model read the start of its text, not only the subject
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_sort_thread ON mail_sort(thread_id);
CREATE INDEX IF NOT EXISTS mail_sort_address ON mail_sort(address);

-- Unsubscribing (mail/unsubscribe.ts): what you chose for a sender, and what came of it.
CREATE TABLE IF NOT EXISTS mail_unsubscribe (
  address     TEXT PRIMARY KEY,                 -- the sender, lower-cased
  state       TEXT NOT NULL,                    -- kept: you said keep | done: unsubscribed | failed | opened: a page you finish yourself
  method      TEXT,                             -- one-click | mailto | link
  detail      TEXT,                             -- what failed, or the outbox id a mailto went out as
  at          INTEGER NOT NULL
);
