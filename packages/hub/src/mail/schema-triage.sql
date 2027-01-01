-- Triage of mail (slice 9, docs/mail-design.md §10, mail/triage.ts): the decision on each new message from a person,
-- made by chat's decision model (learn.ts) from the same kind of facts, and your vote on it. Votes join chat's in
-- training (votes.ts). Not tied to mail_message: a message the server no longer has keeps its row while it has a
-- vote, as chat's triage rows do; rows without one go with it.

CREATE TABLE IF NOT EXISTS mail_triage (
  message_id  TEXT PRIMARY KEY,                 -- mml_
  thread_id   TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  address     TEXT,                             -- the sender, lower-cased: whose person the author feature is
  decision    TEXT NOT NULL,                    -- push | quiet | digest | drop | silent, after quiet hours
  level       TEXT,                             -- what the model rated it, before quiet hours held it
  score       REAL,
  reasons     TEXT NOT NULL,                    -- JSON string[]
  decided_by  TEXT NOT NULL,                    -- rules | learned
  facts       TEXT,                             -- JSON learn.ts Facts; NULL for a silent one
  words       TEXT,                             -- JSON string[]: the model's words of it, kept for learning
  probs       TEXT,                             -- JSON { alert, important } ({ ping, active, interesting } before the tiers)
  delivered   INTEGER NOT NULL DEFAULT 0,       -- a notification went out
  quiet       INTEGER NOT NULL DEFAULT 0,       -- rated after a sync found it, not as it arrived: never notifies, never a line
  feedback    TEXT,                             -- 'drop': less like this; before the tiers, the level you voted it to
  feedback_at INTEGER,
  alert_mark  INTEGER,                          -- 1 should have alerted / louder, 0 alert was wrong / quieter
  created_at  INTEGER NOT NULL,
  was         TEXT,                             -- before the tiers: what it was rated (triage.ts toTiers); NULL after
  loud_view   TEXT                              -- JSON StoredLoud: physical value breakdown for the Why sheet
);
CREATE INDEX IF NOT EXISTS mail_triage_thread ON mail_triage(thread_id);
CREATE INDEX IF NOT EXISTS mail_triage_created ON mail_triage(created_at);
CREATE INDEX IF NOT EXISTS mail_triage_voted ON mail_triage(feedback_at) WHERE feedback IS NOT NULL;

-- Mail can also open on its own before chat installs its schema.
CREATE TABLE IF NOT EXISTS evidence_pending (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY(kind, id)
);
CREATE INDEX IF NOT EXISTS mail_triage_marked ON mail_triage(feedback_at) WHERE feedback_at IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS evidence_mail_triage_insert AFTER INSERT ON mail_triage WHEN new.feedback IS NOT NULL OR new.alert_mark IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_mail_triage_update AFTER UPDATE OF feedback, feedback_at, alert_mark ON mail_triage BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_mail_triage_delete AFTER DELETE ON mail_triage WHEN old.feedback IS NOT NULL OR old.alert_mark IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', old.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
