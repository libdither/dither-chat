-- dither-chat hub schema (SQLite).
--
-- Layers:
--   1. transport     account, vantage, message_seen      which of your accounts sees what
--   2. social graph  identity, person                    who is who, across networks
--   3. places        space, space_edge, conversation, participant
--   4. content       message, attachment, reaction
--   5. overlay       folder, folder_item, notify_rule, triage   hub-only, never written back
--
-- Network objects are keyed by (network, native_id) and get deterministic
-- hub ids (see protocol/src/ids.ts), so re-ingesting anything is a no-op.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 1. transport ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS account (
  id            TEXT PRIMARY KEY,
  network       TEXT NOT NULL,
  label         TEXT NOT NULL,                 -- "main", "alt", "personal"
  color         TEXT NOT NULL,                 -- annotates everything seen through this account
  adapter       TEXT NOT NULL,                 -- adapter kind: 'matrix' | 'signal' | 'discord' | 'demo'
  config        TEXT NOT NULL DEFAULT '{}',    -- non-secret JSON (homeserver, phone, sandbox options)
  token         TEXT NOT NULL,                 -- adapter WebSocket secret
  self_identity TEXT,
  status        TEXT NOT NULL DEFAULT 'offline',
  attention     TEXT,                          -- JSON Attention
  capabilities  TEXT NOT NULL DEFAULT '[]',
  live_view     TEXT,                          -- JSON {vncPort,width,height} while a sandbox runs
  upload_limits TEXT,                          -- JSON UploadLimits, as reported by the adapter (NULL: default)
  enabled       INTEGER NOT NULL DEFAULT 1,
  demo          INTEGER NOT NULL DEFAULT 0,
  position      REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

-- Which account observes which space or conversation, plus that account's
-- read state. Two Discord accounts in the same guild give two vantage rows on
-- one space row.
CREATE TABLE IF NOT EXISTS vantage (
  account_id   TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  target_kind  TEXT NOT NULL CHECK (target_kind IN ('space', 'conversation')),
  target_id    TEXT NOT NULL,
  last_read_ts INTEGER,
  import_read_run TEXT,                      -- only this backup run can still advance the initial position
  unread       INTEGER NOT NULL DEFAULT 0,
  mentions     INTEGER NOT NULL DEFAULT 0,
  -- Of those mentions, how many were @everyone, @all, @here or @topic (attention.ts weighs them less).
  wildcards    INTEGER NOT NULL DEFAULT 0,
  native_mute  TEXT,                           -- JSON NativeMute, as the network reports it
  PRIMARY KEY (account_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS vantage_target ON vantage(target_kind, target_id);

-- 2. social graph ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS person (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  avatar_url TEXT,
  note       TEXT,
  starred    INTEGER NOT NULL DEFAULT 0,      -- VIP: always notify
  is_self    INTEGER NOT NULL DEFAULT 0,
  manual     INTEGER NOT NULL DEFAULT 0,      -- the user merged or renamed it; ingest won't touch the name
  created_at INTEGER NOT NULL,
  name_source TEXT NOT NULL DEFAULT 'network', -- network | merge (P.NameSource); 'user' until 2026-11-11, when nicknames moved to identity
  face_id    TEXT,                            -- the account they are shown by: its name as you see it and its picture
  face_pinned INTEGER NOT NULL DEFAULT 0,     -- you chose face_id (Make Main Account); else the hub keeps or chooses one
  picture_identity_id TEXT,                   -- the account whose picture they show, when you chose one other than face_id's
  name_identity_id TEXT,                      -- with name_field: the name you chose for them, one account's (P.NameFrom)
  name_field TEXT,                            -- nickname | display | handle
  nickname   TEXT                             -- your name for them, no account's: shown over every account's name
);
CREATE INDEX IF NOT EXISTS person_self ON person(is_self) WHERE is_self = 1;

CREATE TABLE IF NOT EXISTS identity (
  id           TEXT PRIMARY KEY,
  network      TEXT NOT NULL,
  native_id    TEXT NOT NULL,
  handle       TEXT,
  display_name TEXT,
  avatar_url   TEXT,
  is_bot       INTEGER NOT NULL DEFAULT 0,
  person_id    TEXT REFERENCES person(id) ON DELETE SET NULL,
  seen_via     TEXT,                           -- an account id that can fetch this identity's media
  status       TEXT,                           -- JSON { text, emoji, at }: their custom status or About, as last heard
  nickname     TEXT,                           -- your own name for this account, only you see it: set here, or taken from your private nickname on its network
  net_nickname TEXT,                           -- your private nickname for them as their network last said it (Signal), '' none; NULL never said
  net_note     TEXT,                           -- your private note about them as their network last said it (Signal), '' none; NULL never said
  updated_at   INTEGER NOT NULL,
  UNIQUE (network, native_id)
);
CREATE INDEX IF NOT EXISTS identity_person ON identity(person_id);
-- A network saying two of its ids are one account (IdentityFact.sameAs: Partiful's chat id beside its user id). Kept so
-- the two are put with one person once, when first said: a split you made afterwards stays split.
CREATE TABLE IF NOT EXISTS identity_same (
  identity_id TEXT PRIMARY KEY REFERENCES identity(id) ON DELETE CASCADE,
  same_as     TEXT NOT NULL,                  -- the identity it is the same account as
  at          INTEGER NOT NULL
) WITHOUT ROWID;

-- 3. places ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS space (
  id         TEXT PRIMARY KEY,
  network    TEXT NOT NULL,
  native_id  TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('community', 'section')),
  name       TEXT NOT NULL,
  topic      TEXT,
  icon_url   TEXT,
  upload_limits TEXT,                          -- JSON UploadLimits for this space (e.g. Discord server boost tier)
  updated_at INTEGER NOT NULL,
  UNIQUE (network, native_id)
);

-- Containment is a graph: a Matrix room can sit in several spaces, and
-- subspaces can have several parents.
CREATE TABLE IF NOT EXISTS space_edge (
  parent_id  TEXT NOT NULL,                  -- no FK: a parent may be announced after its children
  child_kind TEXT NOT NULL CHECK (child_kind IN ('space', 'conversation')),
  child_id   TEXT NOT NULL,
  position   TEXT,
  PRIMARY KEY (parent_id, child_kind, child_id)
);
CREATE INDEX IF NOT EXISTS space_edge_child ON space_edge(child_kind, child_id);

CREATE TABLE IF NOT EXISTS conversation (
  id              TEXT PRIMARY KEY,
  network         TEXT NOT NULL,
  native_id       TEXT NOT NULL,
  shape           TEXT NOT NULL CHECK (shape IN ('direct', 'group', 'channel', 'thread', 'self')),
  variant         TEXT NOT NULL DEFAULT 'text',
  parent_id       TEXT,                       -- threads: the conversation they hang off
  name            TEXT,
  topic           TEXT,
  avatar_url      TEXT,
  encrypted       INTEGER NOT NULL DEFAULT 0,
  archived        INTEGER NOT NULL DEFAULT 0,
  last_message_id TEXT,
  last_message_at INTEGER,
  live_seq        INTEGER NOT NULL DEFAULT 0, -- first live arrivals in this conversation, independent of network time
  updated_at      INTEGER NOT NULL,
  UNIQUE (network, native_id)
);
CREATE INDEX IF NOT EXISTS conversation_variant ON conversation(variant);
CREATE INDEX IF NOT EXISTS conversation_parent ON conversation(parent_id);
CREATE INDEX IF NOT EXISTS conversation_last_message ON conversation(last_message_at, id);

-- Members of directs, groups and self chats. Big channels don't list members here.
CREATE TABLE IF NOT EXISTS participant (
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  identity_id     TEXT NOT NULL REFERENCES identity(id) ON DELETE CASCADE,
  PRIMARY KEY (conversation_id, identity_id)
);
CREATE INDEX IF NOT EXISTS participant_identity ON participant(identity_id);

-- 4. content -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS message (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  network         TEXT NOT NULL,
  native_id       TEXT NOT NULL,
  author_id       TEXT REFERENCES identity(id),
  ts              INTEGER NOT NULL,
  edited_ts       INTEGER,
  kind            TEXT NOT NULL DEFAULT 'text',
  body            TEXT NOT NULL DEFAULT '',   -- canonical Markdown subset (protocol MessageFact.body)
  reply_to_id     TEXT,                       -- hub id; may point at a message not fetched yet
  thread_id       TEXT,                       -- conversation this message is the root of
  mentions_self   INTEGER NOT NULL DEFAULT 0,
  -- The mention of you was @everyone or @here: it notifies like one, but is not addressed to you.
  mentions_all    INTEGER NOT NULL DEFAULT 0,
  -- The mention of you was of a group you are in (a Zulip user group, a Discord role), not you by name.
  mentions_group  INTEGER NOT NULL DEFAULT 0,
  deleted         INTEGER NOT NULL DEFAULT 0,
  -- When gone, how and when (docs/history.md): 'deleted' or 'disappeared'; the body stays if the hub kept it.
  gone_how        TEXT,
  gone_at         INTEGER,
  arrival_seq     INTEGER,                    -- live_seq at insertion, NULL for rows predating arrival tracking
  arrived_live    INTEGER NOT NULL DEFAULT 0, -- history and moves remember the position without advancing it
  imported        INTEGER NOT NULL DEFAULT 0, -- inserted by a history import, not yet sent by the network (docs/import.md)
  extra           TEXT,
  UNIQUE (network, native_id)
);
CREATE INDEX IF NOT EXISTS message_conv_live ON message(conversation_id, arrival_seq) WHERE arrived_live = 1;
CREATE INDEX IF NOT EXISTS message_conv_ts ON message(conversation_id, ts, id);
-- The inbox, outcomes and embeddings read by time across conversations, and "what you wrote" by author.
CREATE INDEX IF NOT EXISTS message_ts ON message(ts);
CREATE INDEX IF NOT EXISTS message_author_ts ON message(author_id, ts);
-- A profile needs calls in both directions, even when the rest of the history has no calls.
CREATE INDEX IF NOT EXISTS message_call_author ON message(author_id, ts) WHERE kind = 'call' AND deleted = 0;
CREATE INDEX IF NOT EXISTS message_call_conv ON message(conversation_id, ts) WHERE kind = 'call' AND deleted = 0;
-- Deleted and disappeared messages, for Settings → Message history's Forget (docs/history.md).
CREATE INDEX IF NOT EXISTS message_gone ON message(gone_how) WHERE gone_how IS NOT NULL;
-- Logged posts by the post they answer (posts.ts, docs/feed.md "Threads"): a thread read back from what was logged.
CREATE INDEX IF NOT EXISTS message_post_reply ON message(reply_to_id) WHERE native_id LIKE 'post:%';
-- Non-null reply links across all networks, for closeness, attention-time and interaction ties without full table scans.
CREATE INDEX IF NOT EXISTS message_reply_to ON message(reply_to_id) WHERE reply_to_id IS NOT NULL;
-- Logged feed posts by native post id (posts.ts), avoiding full table scan of message.
CREATE INDEX IF NOT EXISTS message_feed_post ON message(network, json_extract(extra, '$.feed.post.id'), ts DESC) WHERE json_extract(extra, '$.feed.post.id') IS NOT NULL;

-- An explicit Forget outlives undoing an import, which can delete the message itself.
-- Keep just the network-scoped message ID and the conversation that owns the decision.
CREATE TABLE IF NOT EXISTS message_forget (
  message_id      TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS message_forget_conv ON message_forget(conversation_id);

-- Full-text search over bodies, kept current by triggers. Store backfills it once for older databases.
-- It follows message.rowid, so after a VACUUM run: INSERT INTO message_fts(message_fts) VALUES ('rebuild');
CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(body, content = 'message', content_rowid = 'rowid', tokenize = "unicode61 remove_diacritics 2");
CREATE TRIGGER IF NOT EXISTS message_fts_insert AFTER INSERT ON message BEGIN
  INSERT INTO message_fts (rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS message_fts_delete AFTER DELETE ON message BEGIN
  INSERT INTO message_fts (message_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER IF NOT EXISTS message_fts_update AFTER UPDATE OF body ON message WHEN old.body IS NOT new.body BEGIN
  INSERT INTO message_fts (message_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO message_fts (rowid, body) VALUES (new.rowid, new.body);
END;
-- The index's words and how many messages have each, for correcting a misspelt word (docs/search.md).
CREATE VIRTUAL TABLE IF NOT EXISTS message_fts_vocab USING fts5vocab(message_fts, row);

-- Search by time (docs/search.md, "How a search runs"): the same words again, keyed by when each message was sent, so
-- newest first (or oldest first) is a walk along the index that stops at the page's end, however many messages match.
-- A key is ts (whole milliseconds: a network may send a fraction) × 1024 plus the message's rowid mod 1024, which keeps messages of one millisecond apart (a taken key
-- moves up to the next free one). search_key maps it to the message by id, which a VACUUM keeps. Prefix indexes for
-- one and two letters: on about a million messages they take the newest matches for "m" or "meeting t" from 160 and 440 ms
-- to under 5, for about 0.3 ms more a new message. Three letters already match few enough words without one.
-- Store fills it in for older messages, newest first, in
-- slices (Store.fillSearchIndexSteps; meta 'search_time_rowid' is how far down it has got, 'search_time_ready' that
-- it is done).
CREATE TABLE IF NOT EXISTS search_key (
  key INTEGER PRIMARY KEY,
  msg TEXT NOT NULL UNIQUE
);
CREATE VIRTUAL TABLE IF NOT EXISTS search_time USING fts5(body, content = '', contentless_delete = 1, prefix = '1 2', tokenize = "unicode61 remove_diacritics 2");
CREATE TRIGGER IF NOT EXISTS search_time_insert AFTER INSERT ON message BEGIN
  INSERT INTO search_key (key, msg) VALUES (
    CASE WHEN EXISTS (SELECT 1 FROM search_key WHERE key = CAST(new.ts AS INTEGER) * 1024 + new.rowid % 1024)
      -- Taken: the first free key after it, so an insert never fails over a key.
      THEN (SELECT k.key + 1 FROM search_key k WHERE k.key >= CAST(new.ts AS INTEGER) * 1024 + new.rowid % 1024
              AND NOT EXISTS (SELECT 1 FROM search_key j WHERE j.key = k.key + 1) ORDER BY k.key LIMIT 1)
      ELSE CAST(new.ts AS INTEGER) * 1024 + new.rowid % 1024 END,
    new.id);
  INSERT INTO search_time (rowid, body) SELECT key, new.body FROM search_key WHERE msg = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_time_delete AFTER DELETE ON message BEGIN
  DELETE FROM search_time WHERE rowid = (SELECT key FROM search_key WHERE msg = old.id);
  DELETE FROM search_key WHERE msg = old.id;
END;
CREATE TRIGGER IF NOT EXISTS search_time_update AFTER UPDATE OF body ON message WHEN old.body IS NOT new.body BEGIN
  DELETE FROM search_time WHERE rowid = (SELECT key FROM search_key WHERE msg = new.id);
  INSERT INTO search_time (rowid, body) SELECT key, new.body FROM search_key WHERE msg = new.id;
END;

-- Forwards this hub sent, by the message they became, so they show as forwards even where the network has no
-- such thing. Keyed by hub message id; the message itself may arrive before or after this row.
CREATE TABLE IF NOT EXISTS forward_sent (
  message_id TEXT PRIMARY KEY,
  data       TEXT NOT NULL,                  -- JSON ForwardView
  created_at INTEGER NOT NULL
);

-- Messages sent through this hub (server.ts send, forward.ts, polls.ts), keyed by hub message id; the message echo
-- may arrive before or after this row. Used to distinguish sends from dither-chat vs. the platform's own app.
CREATE TABLE IF NOT EXISTS message_sent_here (
  message_id TEXT PRIMARY KEY,
  sent_at    INTEGER NOT NULL
) WITHOUT ROWID;

-- The same message arriving through several accounts is stored once.
CREATE TABLE IF NOT EXISTS message_seen (
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  -- On first delivery to this account: 0 ordinary, 1 addressed, 2 wildcard. -1 is still only a backup
  -- on this account, even if another one has received it. Older hubs stored only the shared flags (NULL).
  mention INTEGER,
  system_json TEXT,                         -- validated system facts for this account only
  read_ahead INTEGER,                        -- this account read the message while its timestamp was still in the future
  PRIMARY KEY (message_id, account_id)
);
CREATE INDEX IF NOT EXISTS message_seen_account ON message_seen(account_id);
CREATE TRIGGER IF NOT EXISTS clear_seen_system AFTER UPDATE OF deleted, kind, conversation_id ON message
WHEN OLD.kind = 'system' AND (NEW.deleted = 1 OR NEW.kind <> 'system' OR OLD.conversation_id <> NEW.conversation_id)
BEGIN
  -- Moving clears targets without allowing the old shared columns to become shortcuts.
  UPDATE message_seen SET system_json = CASE
    WHEN NEW.deleted = 1 OR NEW.kind <> 'system' THEN NULL
    WHEN system_json = 'null' THEN 'null'
    ELSE '{"refs":{}}' END
  WHERE message_id = NEW.id;
END;

-- An event announcement is ordinary text. Retire the event reference if the
-- announcement goes away, and suppress the shared fallback after a move.
CREATE TRIGGER IF NOT EXISTS clear_seen_blast AFTER UPDATE OF deleted, kind, conversation_id, extra ON message
WHEN OLD.network IN ('luma', 'partiful') AND OLD.kind <> 'system' AND json_extract(OLD.extra, '$.blast') = 1
  AND (NEW.deleted = 1 OR NEW.kind = 'system' OR json_extract(NEW.extra, '$.blast') IS NOT 1 OR OLD.conversation_id <> NEW.conversation_id)
BEGIN
  UPDATE message_seen SET system_json = CASE
    WHEN NEW.deleted = 1 OR NEW.kind = 'system' OR json_extract(NEW.extra, '$.blast') IS NOT 1 THEN NULL
    ELSE '{"refs":{}}' END
  WHERE message_id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS attachment (
  id         TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  mime       TEXT,
  name       TEXT,
  size       INTEGER,
  width      INTEGER,
  height     INTEGER,
  url        TEXT NOT NULL,                  -- MediaUrl as the adapter gave it
  position   INTEGER NOT NULL DEFAULT 0,
  alt        TEXT,                           -- its description (alt text), searched (rich.ts)
  extra      TEXT                            -- JSON: spoiler, explicit, gif, voice (hub rich.ts attachmentExtra)
);
CREATE INDEX IF NOT EXISTS attachment_message ON attachment(message_id);

-- Only messages with searchable attachments or previews need a second entry. Include their body so
-- "tickets friday" can match a file name and its caption. Use search_key, never a VACUUM-sensitive rowid.
-- Separate items with a private-use token (unicode61 indexes Co) so a phrase cannot straddle files.
CREATE VIRTUAL TABLE IF NOT EXISTS search_detail USING fts5(
  body, files, alt, preview, prefix = '1 2', tokenize = "unicode61 remove_diacritics 2"
);
CREATE VIEW IF NOT EXISTS search_fields AS
  SELECT m.id, k.key, m.body,
    (SELECT group_concat(a.name, ' ' || char(57344) || ' ') FROM attachment a WHERE a.message_id = m.id) AS files,
    (SELECT group_concat(a.alt, ' ' || char(57344) || ' ') FROM attachment a WHERE a.message_id = m.id) AS alt,
    CASE WHEN NOT coalesce(json_extract(m.extra, '$.marks.suppressEmbeds'), 0) THEN
      (SELECT group_concat(t.value, ' ' || char(57344) || ' ')
       FROM json_each(m.extra, '$.embeds') e, json_each(e.value) t
       WHERE t.key IN ('title', 'description', 'url', 'provider', 'author', 'footer') AND t.type = 'text')
    END AS preview
  FROM message m JOIN search_key k ON k.msg = m.id;
-- One refresh path for backfill, ingest, edits, removed attachments and suppressed previews.
CREATE TRIGGER IF NOT EXISTS search_fields_refresh INSTEAD OF INSERT ON search_fields BEGIN
  DELETE FROM search_detail WHERE rowid = (SELECT key FROM search_key WHERE msg = new.id);
  INSERT INTO search_detail(rowid, body, files, alt, preview)
    SELECT key, body, files, alt, preview FROM search_fields
    WHERE id = new.id AND (files IS NOT NULL OR alt IS NOT NULL OR preview IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS search_detail_key AFTER INSERT ON search_key
WHEN EXISTS (SELECT 1 FROM message WHERE id = new.msg AND json_array_length(extra, '$.embeds') > 0)
  OR EXISTS (SELECT 1 FROM attachment WHERE message_id = new.msg) BEGIN
  INSERT INTO search_fields(id) VALUES (new.msg);
END;
CREATE TRIGGER IF NOT EXISTS search_detail_remove AFTER DELETE ON search_key BEGIN
  DELETE FROM search_detail WHERE rowid = old.key;
END;
CREATE TRIGGER IF NOT EXISTS search_detail_edit AFTER UPDATE OF body, extra ON message
WHEN old.body IS NOT new.body OR old.extra IS NOT new.extra BEGIN
  INSERT INTO search_fields(id) VALUES (new.id);
END;
CREATE TRIGGER IF NOT EXISTS search_detail_add_file AFTER INSERT ON attachment BEGIN
  INSERT INTO search_fields(id) VALUES (new.message_id);
END;
CREATE TRIGGER IF NOT EXISTS search_detail_drop_file AFTER DELETE ON attachment BEGIN
  INSERT INTO search_fields(id) VALUES (old.message_id);
END;
CREATE TRIGGER IF NOT EXISTS search_detail_edit_file AFTER UPDATE OF name, alt, message_id ON attachment BEGIN
  INSERT INTO search_fields(id) VALUES (new.message_id);
  INSERT INTO search_fields(id) SELECT old.message_id WHERE old.message_id != new.message_id;
END;

-- Who reacted, as far as we know. See docs/reactions.md.
CREATE TABLE IF NOT EXISTS reaction (
  message_id  TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  identity_id TEXT NOT NULL REFERENCES identity(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  style       TEXT NOT NULL DEFAULT 'normal' CHECK (style IN ('normal', 'super')),
  at          INTEGER,                          -- when it was added; NULL: already there when the hub first saw it
  at_exact    INTEGER NOT NULL DEFAULT 0,       -- 1: the network's own time; 0: when the hub heard (Discord gives none)
  PRIMARY KEY (message_id, identity_id, key, style)
);
CREATE INDEX IF NOT EXISTS reaction_identity_at ON reaction(identity_id, at);

-- One row per reaction shown on a message, in the order they first appeared.
CREATE TABLE IF NOT EXISTS reaction_tally (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  style      TEXT NOT NULL DEFAULT 'normal',
  count      INTEGER,                         -- the network's total; NULL when it names every reactor
  colors     TEXT,                            -- JSON array of CSS colours (super reactions)
  UNIQUE (message_id, key, style)
);

-- Custom emoji seen on reactions or offered by a ReactionContext.
CREATE TABLE IF NOT EXISTS custom_emoji (
  network  TEXT NOT NULL,
  key      TEXT NOT NULL,
  name     TEXT NOT NULL,
  url      TEXT NOT NULL,
  animated INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (network, key)
);

-- 5. overlay (hub-only) ------------------------------------------------------

CREATE TABLE IF NOT EXISTS folder (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  icon     TEXT,
  color    TEXT,
  position REAL NOT NULL,
  parent_id  TEXT,                            -- the folder it sits in (one level: a parent has none)
  parent_pos REAL                             -- its place among the parent's items
);

-- A folder holds anything from any network: communities, single conversations, people.
CREATE TABLE IF NOT EXISTS folder_item (
  folder_id TEXT NOT NULL REFERENCES folder(id) ON DELETE CASCADE,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('space', 'conversation', 'person')),
  item_id   TEXT NOT NULL,
  position  REAL NOT NULL,
  PRIMARY KEY (folder_id, item_kind, item_id)
);

-- How you arranged your sidebar: order, pins, hidden places, closed folders. And whom the @ picker offers there
-- (docs/mentions.md) and how pictures are shown there (docs/pictures.md): NULL inherits from the place it is in.
CREATE TABLE IF NOT EXISTS place_pref (
  kind      TEXT NOT NULL CHECK (kind IN ('folder', 'space', 'conversation')),
  id        TEXT NOT NULL,
  position  REAL,
  pinned    INTEGER NOT NULL DEFAULT 0,
  hidden    INTEGER NOT NULL DEFAULT 0,
  open      INTEGER NOT NULL DEFAULT 0,
  railed    INTEGER NOT NULL DEFAULT 0,
  mention_scope TEXT,                         -- here | friends | everyone
  mention_same  INTEGER,                      -- 1: friends and everyone only on the chat's network
  pictures      TEXT,                         -- mosaic | rows | six | fold | small
  PRIMARY KEY (kind, id)
);

-- Which route a chat sends through when you do not say (docs/chats.md): the one you last chose. A chat is
-- 'person:<id>' or a conversation id; a route is a conversation and one of your accounts in it. Read against the
-- routes the chat has now, so one that went away (a split, an account removed) is passed over, not followed.
CREATE TABLE IF NOT EXISTS chat_route (
  chat_id         TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  set_at          INTEGER NOT NULL
);

-- How a place shows in a view, when you chose (docs/mail.md "Mail as chats", rungs.ts): a view is a chat id
-- ('person:<id>'), a place what shows in it (a mail thread 'mth_…'); `rung` one of protocol RUNGS (hidden, closed,
-- open). Without a row the view's default holds.
CREATE TABLE IF NOT EXISTS place_rung (
  view_id   TEXT NOT NULL,
  place_id  TEXT NOT NULL,
  rung      TEXT NOT NULL,
  set_at    INTEGER NOT NULL,
  PRIMARY KEY (view_id, place_id)
);

-- Categories are questions; scores are a provider's answers; overrides are yours and always win.
CREATE TABLE IF NOT EXISTS category (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  question TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  color    TEXT,
  position REAL NOT NULL DEFAULT 0,
  -- P(yes) at which a place belongs; NULL is the provider's default (protocol categoryThreshold).
  threshold REAL
);
CREATE TABLE IF NOT EXISTS category_score (
  category_id TEXT NOT NULL REFERENCES category(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('space', 'conversation')),
  place_id    TEXT NOT NULL,
  p           REAL NOT NULL,
  provider    TEXT NOT NULL,
  input_hash  TEXT NOT NULL,
  PRIMARY KEY (category_id, kind, place_id)
);
CREATE INDEX IF NOT EXISTS category_score_place ON category_score(kind, place_id);
CREATE TABLE IF NOT EXISTS category_override (
  category_id TEXT NOT NULL REFERENCES category(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('space', 'conversation')),
  place_id    TEXT NOT NULL,
  assigned    INTEGER NOT NULL,
  PRIMARY KEY (category_id, kind, place_id)
);

-- Devices that opted in to Web Push (webpush.ts).
CREATE TABLE IF NOT EXISTS push_subscription (
  id         TEXT PRIMARY KEY,               -- fingerprint of the endpoint
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  label      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_error TEXT,
  failures   INTEGER NOT NULL DEFAULT 0,
  -- added later (synced automatically onto older databases by syncSchemaColumns)
  device          TEXT,
  clears          INTEGER,
  refreshes       INTEGER,                   -- Android can update an existing conversation without posting a new one
  last_error_at   INTEGER,
  last_test_at    INTEGER,
  last_arrived_at INTEGER,                   -- the device said a test push reached it
  first_failed_at INTEGER,                   -- start of the current run of relay failures
  refilled_at     INTEGER                    -- a push reached it while its page was in use: Firefox's quota is full (clears.ts)
);

-- Active operational notification state, decoupled from the activity log (delivery.ts, clears.ts,
-- docs/notifications.md). Holds both:
--   target_id = ''     : hub-wide per-tag delivery/burst state (at, ts, top) for chats, mail threads and notice groups
--   target_id = sub_id : per-subscription showing state for desktop browsers and Android apps (clears.ts, push.ts)
-- Ids, timestamps and tier only; pruned after three days (FORGET_MS).
CREATE TABLE IF NOT EXISTS active_notification (
  target_id TEXT NOT NULL,                   -- '' for hub-wide tag state, else push_subscription.id
  tag       TEXT NOT NULL,                   -- the chat, mail thread or group of notices
  ts        INTEGER NOT NULL,                -- the newest message it showed
  at        INTEGER NOT NULL,                -- when it was sent
  revision  INTEGER,                         -- last device preview, for ordering clears at equal timestamps
  dispatching INTEGER,                       -- delivery awaiting a relay response
  phone_sound_revision INTEGER,              -- distinct alerts can share a timestamp
  top       TEXT,                            -- highest display tier, for target_id = ''
  phone_sound_at INTEGER,                    -- most recent Sound in the phone burst (excludes desk-silenced pushes)
  desk_sound_at  INTEGER,                    -- most recent Sound in the desktop burst
  PRIMARY KEY (target_id, tag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS active_notification_tag ON active_notification(tag);
-- Each clear a browser registration was sent, for its cap, and for the next one within the push's ten minutes to
-- carry again (it may take this one's place at the push service).
CREATE TABLE IF NOT EXISTS push_clear (
  sub_id TEXT NOT NULL,
  at     INTEGER NOT NULL,
  free   INTEGER NOT NULL,                   -- 1: another notification was still showing there, as far as the hub knew
  tags   TEXT NOT NULL                       -- JSON [{ "id": tag, "upTo": ts }]: what it closes
);
CREATE INDEX IF NOT EXISTS push_clear_sub ON push_clear(sub_id, at);

-- One desired notification per chat, mail thread or notice group. No copy of the message text.
-- The empty-target active_notification row remains readable by a rolled-back hub.
CREATE TABLE IF NOT EXISTS notify_state (
  tag TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  newest_ts INTEGER NOT NULL,
  band TEXT NOT NULL CHECK (band IN ('push', 'quiet', 'digest')),
  message_id TEXT,                           -- null for rows adopted from an older hub
  trigger_ts INTEGER NOT NULL,
  alert_id TEXT,                             -- newest Sound trigger, retained across silent updates
  read_ts INTEGER NOT NULL DEFAULT 0,
  phone_sound_at INTEGER,
  desk_sound_at INTEGER,
  phone_sender TEXT,
  phone_ping_at INTEGER,
  desk_sender TEXT,
  desk_ping_at INTEGER,
  desk_muted_ts INTEGER,
  desk_muted_revision INTEGER,
  desk_muted_id TEXT,
  desk_muted_addressed INTEGER,
  desk_muted_forced INTEGER,
  desk_muted_nid TEXT,
  handoff_retry_at INTEGER,
  forced INTEGER NOT NULL DEFAULT 0,
  addressed INTEGER NOT NULL DEFAULT 0,
  importance REAL,
  nid TEXT,
  approval_chat TEXT,
  flush_at INTEGER,
  flush_id TEXT,
  flush_ts INTEGER,
  refresh_at INTEGER,
  refresh_next INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS notify_flush ON notify_state(flush_at) WHERE flush_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS notify_handoff ON notify_state(desk_muted_ts) WHERE desk_muted_ts IS NOT NULL;

-- A registration has one outstanding operation for a tag. A carried sound keeps its original age and identity.
CREATE TABLE IF NOT EXISTS notify_job (
  device TEXT NOT NULL REFERENCES push_subscription(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('send', 'clear')),
  sound INTEGER NOT NULL CHECK (sound IN (0, 1)),
  sound_ts INTEGER,
  sound_revision INTEGER,
  sound_message_id TEXT,
  sound_addressed INTEGER,
  sound_forced INTEGER,
  sound_nid TEXT,
  quiet_only INTEGER NOT NULL DEFAULT 0,
  up_to INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (device, tag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS notify_due ON notify_job(not_before);
CREATE INDEX IF NOT EXISTS notify_tag ON notify_job(tag);

-- A rule of yours on a place or a person (docs/notifications.md): 'all' always alerts, 'digest' keeps a place to
-- the list, 'none' mutes it; no rule is Automatic. Most specific scope wins: conversation > thread parent > section >
-- community > account > network > global. 'mentions' and 'smart' are from before the tiers: 'mentions' still reads
-- as "the network notifies only mentions here", 'smart' rows are deleted at the migration.
CREATE TABLE IF NOT EXISTS notify_rule (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL CHECK (scope IN ('global', 'network', 'account', 'space', 'conversation', 'person', 'keyword')),
  target     TEXT,
  level      TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'smart', 'digest', 'none')),
  created_at INTEGER NOT NULL,
  UNIQUE (scope, target)
);

-- Every live message gets a decision and the reasons for it, so the UI can
-- answer "why did this alert me?" and learn from your marks.
-- The tier, by the codes of the four levels it replaced: 'push' is Alert, 'quiet' Conversation, 'digest' List,
-- 'drop' below the list (docs/notifications.md).
CREATE TABLE IF NOT EXISTS triage (
  message_id  TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  decision    TEXT NOT NULL CHECK (decision IN ('push', 'quiet', 'digest', 'drop', 'silent')),
  score       REAL,                          -- delivery loudness / 100, also the fallback for rows without value_json
  reasons     TEXT NOT NULL,                 -- JSON string[]
  decided_by  TEXT NOT NULL,                 -- 'rules' | 'model' | 'learned'
  feedback    TEXT CHECK (feedback IN ('push', 'quiet', 'digest', 'drop')),  -- a vote from before the tiers: the level you voted it to
  feedback_at INTEGER,
  facts       TEXT,                          -- JSON learn.ts Facts: what it was decided from, for training
  probs       TEXT,                          -- JSON { alert, important }: the model's chances ({ ping, active, interesting } before the tiers)
  shadow      TEXT,                          -- JSON, as probs: the candidate model's, which never decides
  explore     TEXT,                          -- from before the tiers: 'up' | 'down', exploration changed the decision
  propensity  REAL,                          -- from before the tiers: the chance of what exploration did
  created_at  INTEGER NOT NULL,
  was         TEXT,                          -- the level it was decided at before the tiers, when it was
  alert_mark  INTEGER,                       -- your mark: 1 it should have alerted, 0 the alert was wrong
  less_mark   INTEGER,                       -- your mark: 1 less like this
  marked_at   INTEGER,
  loud        REAL,                          -- its loudness on the one scale, 0 to 100 (loudness.ts), deciding or in shadow
  loud_view   TEXT,                          -- JSON { band, live, parts, reasons, why, moment }: what the loudness was worked out from
  value_json  TEXT,                          -- MessageValue, independent of delivery price
  alert_at    INTEGER,                       -- when a Sound was planned, for historical inbox replay
  initial_json TEXT,                         -- fast tier and ranking inputs until the refinement timestamp
  message_ts  INTEGER                        -- the message's ts, kept with the decision (setTriage) for both inbox indexes
);
CREATE INDEX IF NOT EXISTS triage_created ON triage(created_at);
-- The inbox's picks by tier, best first (store.ts inboxQueries).
CREATE INDEX IF NOT EXISTS triage_tier_score ON triage(decision, score DESC, message_ts DESC, message_id);
-- Alerts and Conversations newest first: the inbox's notified pick walks it and stops at its limit.
CREATE INDEX IF NOT EXISTS triage_notified ON triage(message_ts DESC, message_id) WHERE decision IN ('push', 'quiet');
-- 14-day notified/digest rescore lookup (attention.ts rescoreAllSteps): covering index avoids table heap & old rows.
CREATE INDEX IF NOT EXISTS triage_notified_created ON triage(decision, created_at, message_id) WHERE decision IN ('push', 'quiet', 'digest');
CREATE INDEX IF NOT EXISTS triage_feedback ON triage(feedback_at) WHERE feedback IS NOT NULL;
CREATE INDEX IF NOT EXISTS triage_marked ON triage(marked_at) WHERE marked_at IS NOT NULL;

-- Live messages handed to triage and not yet decided (main.ts): a restart decides what a crash left in the queue.
CREATE TABLE IF NOT EXISTS triage_pending (
  message_id TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL
);

-- "Mark all read" tells each network one conversation at a time (readqueue.ts).
CREATE TABLE IF NOT EXISTS read_queue (
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  up_to           TEXT NOT NULL,             -- native message id
  request_id      TEXT,                     -- distinguishes a replacement even for the same message and millisecond
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (account_id, conversation_id)
);

-- ------------------------------------------------------------------ usage and automatic order (usage.ts, docs/organize.md)
-- How much you use each place: decayed seconds and visits (half-life a week), as of score_at. Ids and times only.
CREATE TABLE IF NOT EXISTS place_usage (
  kind        TEXT NOT NULL CHECK (kind IN ('space', 'conversation', 'person')),
  id          TEXT NOT NULL,
  score       REAL NOT NULL DEFAULT 0,
  visit_score REAL NOT NULL DEFAULT 0,
  score_at    INTEGER NOT NULL,
  seconds     REAL NOT NULL DEFAULT 0,     -- all time, not decayed
  visits      INTEGER NOT NULL DEFAULT 0,
  last_visit  INTEGER,
  PRIMARY KEY (kind, id)
);
-- Batches already counted, so a device that resends one (its answer was lost) does not count it twice.
CREATE TABLE IF NOT EXISTS usage_batch (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
-- Sort modes and dismissed folder suggestions, shared by your devices. JSON values.
CREATE TABLE IF NOT EXISTS arrange_setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ------------------------------------------------------------------ button counts (clicks.ts, docs/button-counts.md)
-- Presses of the app's controls per day, from devices that switched it on. Keys and pages are strings from the
-- app's code ("inbox: row (DM, unread)", "conversation"): no names, text or ids.
CREATE TABLE IF NOT EXISTS click_count (
  day    TEXT NOT NULL,             -- the device's date, YYYY-MM-DD
  key    TEXT NOT NULL,
  page   TEXT NOT NULL,
  device TEXT NOT NULL CHECK (device IN ('phone', 'desktop')),
  n      INTEGER NOT NULL,
  PRIMARY KEY (day, key, page, device)
) WITHOUT ROWID;
-- Batches already counted, so a resent one is not counted twice.
CREATE TABLE IF NOT EXISTS click_batch (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- ------------------------------------------------------------------ the inbox's attention score (attention.ts, docs/inbox.md)
-- What each conversation's message metadata says about you there, folded in message order up to a cursor
-- (ts, rowid). Authors, times, replies, mentions and triage decisions only: never what was said.
-- `state` is JSON (attention.ts ConvState); its decayed sums share one reference time.
CREATE TABLE IF NOT EXISTS conv_feature (
  conversation_id TEXT PRIMARY KEY,
  cursor_ts       INTEGER NOT NULL DEFAULT 0,
  cursor_rid      INTEGER NOT NULL DEFAULT 0,
  stale_at        INTEGER,                    -- an older message arrived at this time: fold again from the start once quiet
  state           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conv_feature_stale ON conv_feature(stale_at, conversation_id) WHERE stale_at IS NOT NULL;
-- The same, per author you were addressed by in that conversation (a person, else an identity), so a reply rate
-- can be had per person across all their conversations by summing.
CREATE TABLE IF NOT EXISTS conv_author_feature (
  conversation_id TEXT NOT NULL,
  author_key      TEXT NOT NULL,
  tally           TEXT NOT NULL,              -- JSON Tally
  PRIMARY KEY (conversation_id, author_key)
);
CREATE INDEX IF NOT EXISTS conv_author_feature_author ON conv_author_feature(author_key);
-- Every turn addressed to you that the fold closed (attention.ts, owed.ts): when it began, whether and when you
-- answered, so the owed table can be fitted. Rebuilt with the conversation's features; times and keys only.
-- Your marks on whether a message needs a reply (replymarks.ts, docs/inbox.md "Marks"): none or needs. One per
-- message (a chat message, or mail's with target_kind 'mail'); undone ones are kept with undone_at. `origin_id` is the
-- mark you made when this row was made for another route of the same chat. Not part of the activity log.
CREATE TABLE IF NOT EXISTS reply_mark (
  message_id      TEXT PRIMARY KEY,
  target_kind     TEXT NOT NULL DEFAULT 'message',   -- message, mail
  conversation_id TEXT NOT NULL,                     -- its conversation, or mail thread
  mark            TEXT NOT NULL,                     -- none, needs
  at              INTEGER NOT NULL,
  surface         TEXT,                              -- row, message, notification
  device          TEXT,
  undone_at       INTEGER,
  origin_id       TEXT
);
CREATE INDEX IF NOT EXISTS reply_mark_conversation ON reply_mark(conversation_id);
CREATE INDEX IF NOT EXISTS reply_mark_origin ON reply_mark(origin_id) WHERE origin_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS owed_turn (
  conversation_id TEXT NOT NULL,
  addressed       INTEGER NOT NULL,            -- its first message for you
  shape           TEXT NOT NULL,
  author_key      TEXT,
  answered_at     INTEGER,                     -- your answer (or the message you reacted to); NULL: it ran out
  timed           INTEGER NOT NULL DEFAULT 1,  -- 0: a reaction answered it, at no known time
  dismissed       INTEGER NOT NULL DEFAULT 0,  -- 1: you marked it "No reply needed" (reply_mark)
  PRIMARY KEY (conversation_id, addressed)
) WITHOUT ROWID;
-- The scorecard's people metrics (scorecard.ts): turns answered on a day, and turns begun in a span.
CREATE INDEX IF NOT EXISTS owed_turn_answered ON owed_turn(answered_at) WHERE answered_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS owed_turn_addressed ON owed_turn(addressed);

-- The chance a turn needs a reply as shown (needsreply.ts), kept once per open turn at 15 min, 1 h, 6 h and 1 day of
-- age, to check against what you did (owed_turn): the calibration record (docs/inbox.md, "Needs a reply"). A year.
CREATE TABLE IF NOT EXISTS needs_prediction (
  conversation_id TEXT NOT NULL,
  addressed       INTEGER NOT NULL,            -- the turn (owed_turn's key)
  age             INTEGER NOT NULL,            -- the age it was kept at, ms
  p               REAL NOT NULL,               -- the chance shown
  table_p         REAL NOT NULL,               -- the owed table's chance alone, to compare
  at              INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, addressed, age)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS needs_prediction_addressed ON needs_prediction(addressed);

-- ------------------------------------------------------------------ status dots (presence.ts, docs/profile.md)
-- How each person is on their network now, as last heard: one row each, current state only, never a history (that
-- is the change log's, behind the adversarial presence switch). Hidden while no account that heard it is online; gone
-- with its accounts, or when stale.
CREATE TABLE IF NOT EXISTS presence_now (
  identity_id TEXT PRIMARY KEY,
  state       TEXT NOT NULL,                   -- online, idle, dnd, offline
  devices     TEXT,                            -- desktop,mobile,web as the network said, comma-separated
  at          INTEGER NOT NULL,                -- when it became so
  heard       INTEGER NOT NULL,                -- when the hub last heard it (written with a change), for staleness
  accounts    TEXT                             -- the accounts that heard this state, comma-separated: shown while one is online
) WITHOUT ROWID;

-- ------------------------------------------------------------------ the change journal (journal.ts, docs/sync.md)
-- What changed, by object, at which position, so a client that comes back asks only for that. Compacted: one row
-- per object, at its latest change. Holds ids only; what an object is now is read from its own table at sync time.
-- `conv` is a message's conversation, so timelines can find their changes. Old rows are dropped (journal.ts); a
-- client from before the oldest kept position starts over with /api/bootstrap.
CREATE TABLE IF NOT EXISTS sync_change (
  kind    TEXT NOT NULL,                       -- account, identity, person, space, conversation, message, attention, usage, or a list: folders, rules...
  id      TEXT NOT NULL,                       -- '*' for a list kept whole
  seq     INTEGER NOT NULL,
  conv    TEXT,
  removed INTEGER NOT NULL DEFAULT 0,
  at      INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sync_change_seq ON sync_change(seq);
-- Pruning needs every position. Resume reads metadata and messages separately. Moves are checked by room ID.
CREATE INDEX IF NOT EXISTS sync_change_meta ON sync_change(seq) WHERE kind NOT IN ('message', 'movedOut');
CREATE INDEX IF NOT EXISTS sync_change_message ON sync_change(seq) WHERE kind = 'message';
CREATE INDEX IF NOT EXISTS sync_change_conv ON sync_change(conv, seq) WHERE conv IS NOT NULL;
CREATE INDEX IF NOT EXISTS sync_change_at ON sync_change(at);

-- ------------------------------------------------------------------ the activity log (activity.ts, docs/activity.md)
-- Labelled data for triage: where you stayed, how you got there, and what each notification led to. Ids, times and
-- counts only: never what was said or searched. Bounded by the retention setting and a row cap; deletable from Settings.

-- One stay on a screen or place. The device sends it again while it lasts, with the same id: the latest wins.
CREATE TABLE IF NOT EXISTS visit (
  id              TEXT PRIMARY KEY,
  device          TEXT NOT NULL,
  device_label    TEXT,
  view            TEXT NOT NULL,             -- VisitView: inbox, conversation, space, person, search, settings...
  conversation_id TEXT,
  space_id        TEXT,
  person_id       TEXT,
  start_at        INTEGER NOT NULL,
  end_at          INTEGER NOT NULL,
  active          REAL NOT NULL DEFAULT 0,   -- seconds visible, focused and in use
  source          TEXT NOT NULL,             -- VisitSource: notification, inbox, rail, search, link, back...
  push_id         TEXT,                      -- the notification tapped
  rank            INTEGER,                   -- inbox row position, attention score and "needs you", when from the inbox
  score           REAL,
  needs           INTEGER,
  depth           INTEGER,                   -- the deepest inbox row on screen during the stay, when the list was
  read_to_id      TEXT,
  read_to_ts      INTEGER,
  sent            INTEGER NOT NULL DEFAULT 0,
  reactions       INTEGER NOT NULL DEFAULT 0,
  history         INTEGER NOT NULL DEFAULT 0,   -- older pages loaded
  threads         INTEGER NOT NULL DEFAULT 0,
  attachments     INTEGER NOT NULL DEFAULT 0,
  next_view       TEXT,
  closed          INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  seen_to_ts      INTEGER,                   -- the newest message on screen, read or not
  owed_since      INTEGER,                   -- the reply you owed there as the stay began (attention's owedSince)
  owed_shown      INTEGER,                   -- and whether its row showed it (↩)
  typed           INTEGER NOT NULL DEFAULT 0,   -- edits to the message box: a count only
  draft_left      INTEGER,                   -- a draft was left in the message box
  exit            TEXT,                      -- VisitExit: route, hidden, closed
  observations    TEXT,                      -- VisitRecord.observations, cumulative snapshots
  shadow_rank     INTEGER                    -- from an inbox row: its position in the shadow order with mail
);
CREATE INDEX IF NOT EXISTS visit_start ON visit(start_at);
CREATE INDEX IF NOT EXISTS visit_end ON visit(end_at);
CREATE INDEX IF NOT EXISTS visit_conv ON visit(conversation_id, start_at) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS visit_person ON visit(person_id, start_at) WHERE person_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS visit_push ON visit(push_id) WHERE push_id IS NOT NULL;
-- A device's latest stay (clears.ts lastVisit): whether its page is in use, at once however long ago it last was.
CREATE INDEX IF NOT EXISTS visit_device ON visit(device, start_at);

-- What you did to an inbox row that says what you made of it (InboxAction): Mark As Read on a row showing a reply
-- you owed. Ids and times only; part of the log (deleted with it, kept for its retention).
CREATE TABLE IF NOT EXISTS inbox_action (
  id          TEXT PRIMARY KEY,               -- made by the device
  device      TEXT NOT NULL,
  action      TEXT NOT NULL,                  -- read
  target_kind TEXT NOT NULL,                  -- conversation, mail
  target_id   TEXT NOT NULL,
  at          INTEGER NOT NULL,
  owed_since  INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_action_at ON inbox_action(at);

-- Every push the hub sends, by the id the device sees (`nid` in the payload), and what came of it.
-- The *_at columns are the first time any device said so; notification_event has each device's word.
CREATE TABLE IF NOT EXISTS notification (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,             -- message, held (quiet hours summary), request (docs/add.md); digest, before the tiers
  message_id      TEXT,
  conversation_id TEXT,
  sent_at         INTEGER NOT NULL,
  devices         INTEGER,                   -- push registrations it went to
  accepted        INTEGER,                   -- of those, how many push servers took it
  delivered_at    INTEGER,
  shown_at        INTEGER,
  suppressed_at   INTEGER,
  tapped_at       INTEGER,
  dismissed_at    INTEGER,
  visible_at      INTEGER,                   -- first confirmed foreground exposure of this message
  replied_at      INTEGER,
  visit_id        TEXT,                      -- the visit the tap led to
  tier            TEXT,                      -- tier of this attempt, retained after its preview expires
  alert           INTEGER,                   -- 1: it sounded where it went (an alert's first push of a burst, a ring); NULL: from before this was kept
  -- What the devices drew, for the Notification calibration page (docs/notifications.md, "Where you saw it"): the words
  -- the hub sent, kept WORDS_KEPT (activity.ts) and then cleared; the rest stays with the row.
  title           TEXT,
  body            TEXT,
  look            TEXT,                      -- JSON: network, icon, tier, count, conv { title, shape }, lines [{ author, body, ts }]
  app_active      INTEGER,                   -- app actively in use when sent, from live watching devices
  computer_in_use INTEGER                    -- 1: a computer had the app in use when it went out
);
CREATE INDEX IF NOT EXISTS notification_sent ON notification(sent_at);
CREATE INDEX IF NOT EXISTS notification_look_sent ON notification(sent_at) WHERE look IS NOT NULL;
CREATE INDEX IF NOT EXISTS notification_conv ON notification(conversation_id, sent_at);
CREATE INDEX IF NOT EXISTS notification_message ON notification(message_id) WHERE message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS notification_event (
  notification_id TEXT NOT NULL,
  device          TEXT NOT NULL DEFAULT '',  -- push registration id, or the page's device id
  event           TEXT NOT NULL,
  at              INTEGER NOT NULL,
  seen            TEXT,                      -- JSON P.NotificationSeen: where and how it showed, as the device said
  PRIMARY KEY (notification_id, device, event)
) WITHOUT ROWID;
-- Each push registration a notification went to (push.ts), for where you saw it: the device, by its label then.
CREATE TABLE IF NOT EXISTS notification_device (
  notification_id TEXT NOT NULL,
  device          TEXT NOT NULL,             -- push_subscription.id
  label           TEXT NOT NULL,
  android         INTEGER NOT NULL DEFAULT 0, -- the Android app (it takes clears), else a browser
  sounds          INTEGER NOT NULL DEFAULT 0, -- sent to sound there
  ok              INTEGER NOT NULL DEFAULT 0, -- its push server took it
  PRIMARY KEY (notification_id, device)
) WITHOUT ROWID;

-- A push the hub did not send (notify.ts, docs/notifications.md "One notification per conversation"): `watched`, the
-- chat was open at its newest message on a computer in use; `capped`, a silent Conversation within its chat's ten
-- minutes. Ids and times only; part of the log (deleted with it, kept for its retention).
CREATE TABLE IF NOT EXISTS push_skip (
  message_id      TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  why             TEXT NOT NULL,             -- watched, capped
  at              INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_skip_at ON push_skip(at);

-- For you (foryou.ts, docs/foryou.md): each item a page was served, with the exact chance of its slot, and what each
-- device said happened to it. Ids and numbers only: never what was said. Part of the activity log: written only while
-- it is on, pruned with its retention, deleted with it.
CREATE TABLE IF NOT EXISTS foryou_item (
  id              TEXT PRIMARY KEY,
  epoch           TEXT NOT NULL,             -- the snapshot it was served from
  message_id      TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  author_id       TEXT,
  position        INTEGER NOT NULL,          -- from 0, in the snapshot
  slot            TEXT NOT NULL,             -- 'rank' or 'explore'
  propensity      REAL NOT NULL,             -- the exact chance of this item in this slot: 1 for 'rank'
  score           REAL,                      -- what ordered it: importance times freshness
  prior           REAL,                      -- triage's importance
  age_ms          INTEGER,                   -- how old the message was when the snapshot was taken
  burst_n         INTEGER,                   -- messages in its burst, it included
  chars           INTEGER,                   -- its text's length: how long reading it takes
  reply           INTEGER NOT NULL DEFAULT 0, -- it replies to a message (shown quoted)
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS foryou_item_created ON foryou_item(created_at);
CREATE INDEX IF NOT EXISTS foryou_item_conv ON foryou_item(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS foryou_event (
  item_id TEXT NOT NULL,
  device  TEXT NOT NULL,
  kind    TEXT NOT NULL,                     -- ForYouEventKind: shown, clicked, more, less, hidden
  at      INTEGER NOT NULL,                  -- when it first happened
  ms      INTEGER,                           -- shown: milliseconds on screen, summed
  PRIMARY KEY (item_id, device, kind)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS foryou_event_at ON foryou_event(at);

-- The scorecard (scorecard.ts, docs/scorecard.md): how the notification and inbox models did on each local day, scored
-- once the day's outcomes are in. One row per day and metric (protocol SCORE_CHARTS). Numbers only: no ids, no text.
CREATE TABLE IF NOT EXISTS model_score (
  day    TEXT NOT NULL,                      -- the hub's local day, YYYY-MM-DD
  metric TEXT NOT NULL,                      -- e.g. alert.opened, importance.auc_start, inbox.mrr
  value  REAL,                               -- NULL: nothing to score that day
  n      INTEGER NOT NULL,                   -- how many it is of
  extra  TEXT,                               -- JSON of more counts, e.g. {"opened": 19}
  at     INTEGER NOT NULL,                   -- when it was scored
  PRIMARY KEY (day, metric)
) WITHOUT ROWID;

-- What triage knew from the log when it decided (DITHER_ACTIVITY_FEATURES), so training sees no later outcomes.
CREATE TABLE IF NOT EXISTS triage_input (
  message_id TEXT PRIMARY KEY,
  features   TEXT NOT NULL,                  -- JSON { conversation, person } of PlaceActivity
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_input_at ON triage_input(at);

-- The last About an adapter gave for a conversation or space, per account (about.ts, docs/group-settings.md).
-- Shown, read-only, while that account is offline. Native ids inside, as the adapter sent it.
CREATE TABLE IF NOT EXISTS about (
  target_id  TEXT NOT NULL,                  -- cnv_… or spc_…
  account_id TEXT NOT NULL,
  data       TEXT NOT NULL,                  -- JSON About
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (target_id, account_id)
) WITHOUT ROWID;
-- People's Friends and Following read the follows in kept profiles (add.ts profileFollows, docs/profile.md
-- "Connections"): only these rows, not every profile with its posts. The query repeats this WHERE to use it.
CREATE INDEX IF NOT EXISTS about_following ON about(account_id) WHERE json_extract(data, '$.relationship') = 'following';

-- History (docs/history.md). What changed about places and people: old and new as JSON, who did it when the
-- network says. Message-level history lives in message_event and receipt, which go with their message.
CREATE TABLE IF NOT EXISTS change_log (
  id          INTEGER PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation', 'space', 'identity')),
  target_id   TEXT NOT NULL,
  field       TEXT NOT NULL,              -- name, topic, avatar, displayName, …, a setting key, member, role
  old         TEXT,                       -- JSON
  new         TEXT,                       -- JSON
  actor_id    TEXT,                       -- identity that made the change
  at          INTEGER NOT NULL,
  account_id  TEXT,                       -- the observing account or its successor for retained media
  reassigned  INTEGER NOT NULL DEFAULT 0  -- the successor did not supply this observation
);
-- A retained change may outlive the account that saw it, including during a code rollback.
CREATE TRIGGER IF NOT EXISTS change_log_reassigned AFTER UPDATE OF account_id ON change_log
WHEN OLD.account_id IS NOT NEW.account_id
BEGIN
  UPDATE change_log SET reassigned = 1 WHERE id = NEW.id;
END;
CREATE INDEX IF NOT EXISTS change_log_field_at ON change_log(field, at);
CREATE INDEX IF NOT EXISTS change_log_target_at ON change_log(target_kind, target_id, at);
CREATE INDEX IF NOT EXISTS change_log_target ON change_log(target_kind, target_id, field, at);

-- What happened to a message besides being deleted: earlier versions, reactions taken back, pins.
CREATE TABLE IF NOT EXISTS message_event (
  id         INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('edit', 'unreact', 'pin', 'unpin')),
  data       TEXT,                        -- JSON: edit { body } (the version before); unreact { key, style, cleared?, exact?, added?, addedExact? }
  actor_id   TEXT,
  at         INTEGER NOT NULL,
  account_id TEXT,
  confirmed_at INTEGER                    -- latest matching pin report folded into this history entry
);
CREATE INDEX IF NOT EXISTS message_event_msg ON message_event(message_id, kind, at);

-- Who got, read and played your messages. The first time of each counts.
CREATE TABLE IF NOT EXISTS receipt (
  message_id  TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  identity_id TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('delivered', 'read', 'played')),
  at          INTEGER NOT NULL,
  PRIMARY KEY (message_id, identity_id, state)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS receipt_identity_at ON receipt(identity_id, at);

-- ------------------------------------------------------------------ history imports (imports/, docs/import.md)
-- Sources themselves live under <data>/imports/sources/<id>/; these rows say what each import did, so it can be
-- rerun, reviewed and undone. A message inserted by an import has message.imported = 1 until the network sends it.
CREATE TABLE IF NOT EXISTS import_run (
  id          TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL,
  source_sha  TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  reader      TEXT NOT NULL,
  dry_run     INTEGER NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL,              -- running, done, error, stopped
  counts      TEXT,                       -- JSON ImportCounts
  error       TEXT
);

-- Which sources brought a message. With imported = 1 and only one source here, undoing that source deletes it.
CREATE TABLE IF NOT EXISTS import_origin (
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  source_sha TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  PRIMARY KEY (message_id, source_sha)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS import_origin_source ON import_origin(source_sha);

-- Where a source disagrees with the hub. The hub keeps its version until a decision says otherwise.
CREATE TABLE IF NOT EXISTS import_conflict (
  message_id   TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,             -- body, deleted
  source_sha   TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  source_value TEXT NOT NULL,             -- JSON: what the source says
  detected_at  INTEGER NOT NULL,
  decision     TEXT,                      -- NULL (keep the hub's), 'take-source', 'ignore'
  decided_at   INTEGER,
  PRIMARY KEY (message_id, kind, source_sha)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS import_conflict_source ON import_conflict(source_sha, kind);

-- The gap between an import and live sync, fetched page by page through the account (imports/gapfill.ts).
CREATE TABLE IF NOT EXISTS gap_fill (
  account_id      TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  gap_end         INTEGER,                -- newest imported message; NULL: none, so back to the start
  pages           INTEGER NOT NULL DEFAULT 0,
  fetched         INTEGER NOT NULL DEFAULT 0,
  done            INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (account_id, conversation_id)
) WITHOUT ROWID;

-- Index jobs (jobs.ts, docs/indexing.md): fetch a server, a folder of servers or a conversation whole, through your
-- accounts, paced per account, carried on after a restart, and run again if they repeat.
CREATE TABLE IF NOT EXISTS job (
  id            TEXT PRIMARY KEY,
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('space', 'folder', 'conversation')),
  target_id     TEXT NOT NULL,
  history       INTEGER NOT NULL,
  members       INTEGER NOT NULL,
  priority      INTEGER NOT NULL DEFAULT 1, -- 0 low, 1 normal, 2 high
  repeat_hours  REAL,                     -- NULL: once
  state         TEXT NOT NULL,            -- queued, running, paused, done, failed
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  next_run_at   INTEGER,                  -- a repeating job's next run
  skipped       INTEGER NOT NULL DEFAULT 0,
  error         TEXT
);

-- One conversation to page back to its start, or one space whose members to walk, in a job's current run.
CREATE TABLE IF NOT EXISTS job_task (
  job_id      TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('threads', 'history', 'members')),
  target_id   TEXT NOT NULL,              -- cnv_ for threads and history, spc_ for members
  account_id  TEXT NOT NULL,
  cursor      INTEGER,                    -- history: the next page ends before this ts; NULL: from now
  walk        TEXT,                       -- members: JSON name prefixes still to ask; threads: JSON {archived, offset}
  pages       INTEGER NOT NULL DEFAULT 0,
  fetched     INTEGER NOT NULL DEFAULT 0, -- messages new to the hub, or members listed
  done        INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (job_id, kind, target_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS job_task_account ON job_task(account_id, done);

-- Stretches of a conversation known to be whole: fetched page after page with nothing between. A later run skips
-- them, so a repeating job fetches only what is new. from_ts 0: back to the conversation's start.
CREATE TABLE IF NOT EXISTS history_span (
  conversation_id TEXT NOT NULL,
  from_ts         INTEGER NOT NULL,
  to_ts           INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, from_ts)
) WITHOUT ROWID;

-- Catching up (catchup.ts, docs/catch-up.md): a stretch of time where the hub may be missing messages, across an
-- account's chats (scope 'account') or only in the chats reports named ('chat'), and what it did about it. One open
-- hole per account and time: reports close to it join it.
CREATE TABLE IF NOT EXISTS catchup_hole (
  id              TEXT PRIMARY KEY,
  scope           TEXT NOT NULL CHECK (scope IN ('account', 'chat')),
  account_id      TEXT NOT NULL,
  conversation_id TEXT,                   -- the first chat a report named
  from_ts         INTEGER NOT NULL,       -- the account's stretch; a 'chat' hole's spans its named chats
  to_ts           INTEGER NOT NULL,
  named           TEXT,                   -- JSON {conversation id: {from, to}}: chats fetched whatever the plan says
  strength        TEXT NOT NULL CHECK (strength IN ('possible', 'likely', 'sure')),
  causes          TEXT NOT NULL,          -- JSON CatchUpCause[], first first
  notes           TEXT NOT NULL,          -- JSON string[], newest last
  state           TEXT NOT NULL,          -- CatchUpState; 'planning' until its chats are planned
  plan_at         INTEGER NOT NULL,       -- planned no sooner (reports a few minutes apart merge first)
  all_chats       INTEGER NOT NULL DEFAULT 0, -- asked to check the chats a plan leaves out too
  left_out        TEXT,                   -- JSON [{why, count}]: chats the plan left out
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS catchup_hole_account ON catchup_hole(account_id, state);

-- One chat a hole fetches: paged back from to_ts to from_ts, jumping over history_span (historypage.ts).
CREATE TABLE IF NOT EXISTS catchup_task (
  hole_id         TEXT NOT NULL REFERENCES catchup_hole(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  rank            INTEGER NOT NULL,       -- the order it goes in, 0 first
  probe           INTEGER NOT NULL DEFAULT 0, -- one of the few a 'possible' hole checks first
  expected        REAL NOT NULL DEFAULT 0,    -- messages the hub expected in the stretch
  why             TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'queued', -- queued, done, failed, skipped, unfetchable
  from_ts         INTEGER NOT NULL,
  to_ts           INTEGER NOT NULL,
  cursor          INTEGER,                -- the next page ends before this ts; NULL: from to_ts
  walk            TEXT,                   -- JSON {next, at, tries}: the adapter's own cursor there; times asked again
  pages           INTEGER NOT NULL DEFAULT 0,
  found           INTEGER NOT NULL DEFAULT 0,
  unsure          INTEGER NOT NULL DEFAULT 0, -- a page's messages came after its answer: `found` may miss some
  error           TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (hole_id, conversation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS catchup_task_account ON catchup_task(account_id, state);

-- The latest a network said a chat's newest message was, once checked: the same claim does not open a hole twice.
CREATE TABLE IF NOT EXISTS catchup_claim (
  conversation_id TEXT PRIMARY KEY,
  ts              INTEGER NOT NULL
) WITHOUT ROWID;

-- Observation gaps (downtime.ts, catchup.ts, docs/catch-up.md): stretches where the hub itself was down (scope 'hub',
-- cause 'crash' or 'stop') or an individual account was offline for at least OFFLINE_MIN_MS (scope 'account', cause
-- 'offline'). Read by presence history charts and observational models so unmonitored periods are treated as unknown
-- rather than observed silence.
CREATE TABLE IF NOT EXISTS observation_gap (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL CHECK (scope IN ('hub', 'account')),
  account_id TEXT,                        -- NULL for scope = 'hub'
  cause      TEXT NOT NULL CHECK (cause IN ('crash', 'stop', 'offline')),
  from_ts    INTEGER NOT NULL,
  to_ts      INTEGER NOT NULL,
  note       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS observation_gap_scope_to ON observation_gap(scope, to_ts, from_ts);
CREATE INDEX IF NOT EXISTS observation_gap_account_to ON observation_gap(account_id, to_ts, from_ts) WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS observation_gap_to ON observation_gap(to_ts DESC, from_ts DESC);

-- Remote media (an attachment's URL) the archiver could not keep, so it stops asking (mediaarchive.ts).
CREATE TABLE IF NOT EXISTS media_archive_fail (
  key     TEXT PRIMARY KEY,               -- sha256 of the URL, as the media cache names it
  tries   INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  error   TEXT
) WITHOUT ROWID;

-- What each kept file is by its bytes (mediainfo.ts, fileinfo.ts, docs/files.md), keyed like the media cache: the
-- sha256 of the attachment's URL. Names and sizes of an archive's first entries in `list`; nothing is extracted.
CREATE TABLE IF NOT EXISTS media_info (
  key      TEXT PRIMARY KEY,
  mime     TEXT NOT NULL,
  kind     TEXT NOT NULL,               -- protocol FileKind: the viewer that shows it
  size     INTEGER NOT NULL,
  pages    INTEGER,
  encoding TEXT,
  lines    INTEGER,
  language TEXT,
  entries  INTEGER,
  list     TEXT,                        -- JSON [{name, size, dir?}]
  width    INTEGER,
  height   INTEGER,
  duration REAL,                        -- seconds
  partial  INTEGER NOT NULL DEFAULT 0,  -- lines or entries counted in the first part only
  version  INTEGER NOT NULL,            -- fileinfo.ts SNIFF_VERSION
  at       INTEGER NOT NULL
) WITHOUT ROWID;

-- Who your accounts have seen as a member of which space, from what their clients loaded anyway (a `members` event,
-- source 'seen'). Adversarial: written only with the members setting on (docs/history.md). Never the whole list.
CREATE TABLE IF NOT EXISTS membership (
  space_id    TEXT NOT NULL,              -- spc_…
  identity_id TEXT NOT NULL,              -- idn_…
  joined_at   INTEGER,                    -- where the network says
  roles       TEXT,                       -- JSON: role names
  nick        TEXT,
  source      TEXT NOT NULL CHECK (source IN ('seen', 'walk')),
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  account_id  TEXT,                       -- the account that saw them last
  PRIMARY KEY (space_id, identity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS membership_identity ON membership(identity_id);

-- A space's member and online counts as the network last gave them, beside how many membership has.
CREATE TABLE IF NOT EXISTS member_coverage (
  space_id    TEXT PRIMARY KEY,
  total       INTEGER,
  online      INTEGER,
  reported_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Place-level role catalog (Discord guild roles, Zulip user groups, Matrix levels, etc.) and unified per-place
-- member metadata across both spaces and group conversations (store/members.ts, docs/history.md).
-- Roster and About state is always kept (what native apps already display); passive big-space tracking ('seen')
-- remains gated behind the adversarial members setting alongside `membership`.
CREATE TABLE IF NOT EXISTS place_role (
  place_kind   TEXT NOT NULL CHECK (place_kind IN ('space', 'conversation')),
  place_id     TEXT NOT NULL,               -- spc_… or cnv_…
  role_id      TEXT NOT NULL,               -- native role id
  name         TEXT NOT NULL,
  color        TEXT,
  position     INTEGER NOT NULL DEFAULT 0,
  icon_url     TEXT,
  emoji        TEXT,
  hoist        INTEGER NOT NULL DEFAULT 0,
  managed      INTEGER NOT NULL DEFAULT 0,
  capabilities TEXT,                        -- JSON array of MemberCapability
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (place_kind, place_id, role_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS place_member (
  place_kind      TEXT NOT NULL CHECK (place_kind IN ('space', 'conversation')),
  place_id        TEXT NOT NULL,            -- spc_… or cnv_…
  identity_id     TEXT NOT NULL,            -- idn_…
  nick            TEXT,
  avatar_url      TEXT,
  role_ids        TEXT,                     -- JSON array of place_role.role_id
  roles           TEXT,                     -- JSON array of role names (legacy)
  rank            INTEGER,                  -- numeric standing / Matrix power level
  capabilities    TEXT,                     -- JSON array of MemberCapability
  label           TEXT,                     -- JSON { text?, emoji? }
  joined_at       INTEGER,
  timed_out_until INTEGER,
  boosting_since  INTEGER,
  flags           INTEGER NOT NULL DEFAULT 0,
  extra           TEXT,                     -- JSON overflow bag for network-specific metadata
  source          TEXT NOT NULL CHECK (source IN ('roster', 'seen', 'walk', 'about')),
  first_seen      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  account_id      TEXT,
  PRIMARY KEY (place_kind, place_id, identity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS place_member_identity ON place_member(identity_id);

CREATE TABLE IF NOT EXISTS place_member_state (
  place_kind   TEXT NOT NULL CHECK (place_kind IN ('space', 'conversation')),
  place_id     TEXT NOT NULL,
  total        INTEGER,
  online       INTEGER,
  complete     INTEGER NOT NULL DEFAULT 0,  -- 1 when full current roster is held
  admins_known INTEGER NOT NULL DEFAULT 0,  -- 1 when all admins/approvers are known
  reported_at  INTEGER NOT NULL,
  PRIMARY KEY (place_kind, place_id)
) WITHOUT ROWID;

-- Notices (notices/, docs/notices.md): what accounts and services tell you through dither-accounts' `notifications`
-- interface, each with triage's decision on it. Kept 30 days; a marked one longer, while it is learned from.
CREATE TABLE IF NOT EXISTS notice (
  id          TEXT PRIMARY KEY,           -- ntc_<hash(account, native id)>: also the id marks take
  account     TEXT NOT NULL,              -- the manager's account id
  native_id   TEXT NOT NULL,              -- the extractor's own id
  grp         TEXT NOT NULL,              -- ntg_<hash(account, context or source)>: one notification per group
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT,
  url         TEXT,
  reason      TEXT,
  context     TEXT,
  subject     TEXT,                       -- JSON {kind, title, url, state}
  actors      TEXT,                       -- JSON [{name, url}]
  urgency     TEXT NOT NULL CHECK (urgency IN ('high', 'normal', 'low')),
  at          INTEGER NOT NULL,           -- when the source last raised it
  unread      INTEGER NOT NULL DEFAULT 1,
  read_at     INTEGER,
  decision    TEXT,                       -- push | digest | drop | silent; null until decided
  importance  REAL,
  alert       REAL,                       -- the alert chance
  reasons     TEXT,                       -- JSON, the deciding one first
  decided_by  TEXT,
  facts       TEXT,                       -- JSON learn.ts Facts, for marks to be learned from
  words       TEXT,                       -- JSON
  delivered   INTEGER NOT NULL DEFAULT 0, -- a notification went out
  caught      INTEGER NOT NULL DEFAULT 0, -- decided as a catch-up found it (it notified nobody)
  shown_ts    INTEGER,                    -- its time (at) as its notification last showed it; kept across updates
  held_at     INTEGER,                    -- when quiet hours first held it (counted once for their summary)
  decided_at  INTEGER,
  alert_mark  INTEGER,                    -- 1 should have alerted, 0 the alert was wrong
  less_mark   INTEGER,                    -- 1 less like this
  marked_at   INTEGER,
  created_at  INTEGER NOT NULL,
  loud_view   TEXT                        -- JSON StoredLoud: physical value breakdown for the Why sheet
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS notice_at ON notice(at);
CREATE INDEX IF NOT EXISTS notice_grp ON notice(grp, at);
CREATE INDEX IF NOT EXISTS notice_marked ON notice(marked_at) WHERE marked_at IS NOT NULL;

-- Same person? (matches.ts, docs/same-person.md). What you said about a suggested pair: 'no' for good, 'later' until
-- `until`. key: the two sides' ids (per_… or idn_…), sorted, joined with '+'.
CREATE TABLE IF NOT EXISTS match_decision (
  key      TEXT PRIMARY KEY,
  decision TEXT NOT NULL CHECK (decision IN ('no', 'later', 'yes')),
  until    INTEGER,
  features TEXT,                            -- JSON: the evidence weights by kind when decided, to learn from
  at       INTEGER NOT NULL
) WITHOUT ROWID;
-- Profile pictures as a 64-bit difference hash (hex), made by the browser: the hub draws no pictures. url: the stored
-- picture it was made from, so a new picture is hashed again.
CREATE TABLE IF NOT EXISTS picture_hash (
  identity_id TEXT PRIMARY KEY,
  url         TEXT NOT NULL,
  hash        TEXT,                         -- NULL: the picture would not load
  at          INTEGER NOT NULL
) WITHOUT ROWID;
-- Local CLIP vision embeddings of cached profile pictures (match-vision.ts), quantized int8 (512 bytes/picture).
CREATE TABLE IF NOT EXISTS picture_embed (
  identity_id TEXT PRIMARY KEY,
  url         TEXT NOT NULL,
  model       TEXT NOT NULL,
  vec         BLOB,                         -- NULL: image could not be decoded
  scale       REAL,
  at          INTEGER NOT NULL
) WITHOUT ROWID;
-- jev's answers on a pair's two profile cards, by the cards' hash: asked once per version of the cards.
CREATE TABLE IF NOT EXISTS match_model (
  key  TEXT PRIMARY KEY,
  card TEXT NOT NULL,                       -- hash of the text jev read
  p    REAL NOT NULL,
  at   INTEGER NOT NULL
) WITHOUT ROWID;
-- Each version of a profile while profiles are collected (adversarial, docs/same-person.md): what the network said,
-- without posts. The `about` table keeps the last answer either way; this keeps the ones before.
CREATE TABLE IF NOT EXISTS profile_version (
  id          INTEGER PRIMARY KEY,
  identity_id TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  data        TEXT NOT NULL,                -- JSON PersonAbout
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profile_version_identity ON profile_version(identity_id, at);

-- Posts you follow (follows.ts, docs/feed.md "Following a post"): each has a conversation of its own (variant
-- 'follow') where its replies found from then on go, and the hub reads the thread again for them at a slowing pace.
CREATE TABLE IF NOT EXISTS post_follow (
  conversation_id TEXT PRIMARY KEY REFERENCES conversation(id) ON DELETE CASCADE,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,   -- reads the thread
  network         TEXT NOT NULL,
  post            TEXT NOT NULL,            -- the network's id for the post
  since           INTEGER NOT NULL,         -- followed (again)
  last_new        INTEGER NOT NULL,         -- a check last found a new reply, or `since`
  gap             INTEGER NOT NULL,         -- ms from the last check to the next
  next_at         INTEGER,                  -- the next check; NULL once stopped
  checked_at      INTEGER,
  stopped         INTEGER,                  -- checks stopped then; NULL while they go on
  why             TEXT                      -- 'unfollowed' | 'quiet' (a week with no new reply)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS post_follow_post ON post_follow(network, post);
-- When each reply in a followed post's conversation was found: those found since it was last read are new there.
CREATE TABLE IF NOT EXISTS post_follow_found (
  message_id      TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  at              INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS post_follow_found_conv ON post_follow_found(conversation_id, at);

-- People search keeps every identity's names in memory (Store.findPeople) and reloads only those written since:
-- these triggers note which. (Not OR IGNORE: an outer statement's conflict clause would override it.)
CREATE TABLE IF NOT EXISTS people_dirty (id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS people_dirty_identity_insert AFTER INSERT ON identity BEGIN
  INSERT INTO people_dirty (id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = new.id);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_identity_update AFTER UPDATE OF display_name, handle, nickname, net_nickname, net_note, status, person_id ON identity BEGIN
  INSERT INTO people_dirty (id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = new.id);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_identity_delete AFTER DELETE ON identity BEGIN
  INSERT INTO people_dirty (id) SELECT old.id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = old.id);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_person AFTER UPDATE OF name, note, starred, is_self ON person BEGIN
  INSERT INTO people_dirty (id) SELECT id FROM identity WHERE person_id = new.id AND id NOT IN (SELECT id FROM people_dirty);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_about_insert AFTER INSERT ON about WHEN new.target_id LIKE 'idn\_%' ESCAPE '\' BEGIN
  INSERT INTO people_dirty (id) SELECT new.target_id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = new.target_id);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_about_update AFTER UPDATE OF data ON about WHEN new.target_id LIKE 'idn\_%' ESCAPE '\' BEGIN
  INSERT INTO people_dirty (id) SELECT new.target_id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = new.target_id);
END;
CREATE TRIGGER IF NOT EXISTS people_dirty_change_log AFTER INSERT ON change_log WHEN new.target_kind = 'identity' AND new.field IN ('displayName', 'handle') BEGIN
  INSERT INTO people_dirty (id) SELECT new.target_id WHERE NOT EXISTS (SELECT 1 FROM people_dirty WHERE id = new.target_id);
END;

-- Who was seen at which event (docs/events.md "People"): hosts, and guests on a list the site showed by name. Never a
-- guest of a list the host hid (guestsShown 'count' or 'hidden'): such a read removes the event's guest rows instead.
-- rsvp: theirs when the site said it (your own account's, from the event's `rsvp`). The event is the post the hub logged
-- as message `post:<event>` on its network.
CREATE TABLE IF NOT EXISTS event_seen (
  identity_id TEXT NOT NULL,
  network     TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  role        TEXT NOT NULL,                -- 'host' | 'guest'
  rsvp        TEXT,
  first_at    INTEGER NOT NULL,
  seen_at     INTEGER NOT NULL,
  PRIMARY KEY (identity_id, network, event_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS event_seen_event ON event_seen(network, event_id);

-- Your answers about messages on the one loudness scale (loudlearn.ts, docs/notifications.md "What it learns from"): a
-- check-in, Louder / Quieter, a notification's Worth it / Could have waited, and the optional why. Ids, codes and
-- times only: free text is read by the local model and never kept.
CREATE TABLE IF NOT EXISTS attn_answer (
  id              TEXT PRIMARY KEY,
  message_id      TEXT,
  conversation_id TEXT,
  author          TEXT,                      -- the person (else identity) who wrote it
  answer          TEXT NOT NULL,             -- P.AttnAnswer
  source          TEXT NOT NULL,             -- P.AttnSource
  scope           TEXT,                      -- Louder / Quieter: 'person' | 'chat'; null: this kind of message
  checkin_id      TEXT,                      -- the check-in (before the feed) or feed item it answers
  band            TEXT,                      -- the loudness band it had (shadow or live)
  parts           TEXT,                      -- feed: JSON, the parts it was wrong about (the answer moves only those)
  chance          REAL,                      -- feed: the chance its card was drawn with
  sounded         INTEGER NOT NULL DEFAULT 0, -- it sounded, as it was actually sent
  why_asked       INTEGER NOT NULL DEFAULT 0, -- the app was told to ask why
  reason          TEXT,                      -- P.WhyReason
  wait            TEXT,                      -- P.WhyWait
  texted          INTEGER NOT NULL DEFAULT 0, -- the reason came from your words (via the local model)
  until           INTEGER,                   -- the change ends then
  at              INTEGER NOT NULL,
  vote            TEXT,                      -- current up/down vote on the delivered decision
  effect          TEXT,                      -- prediction, repeat count and refit result
  why_at          INTEGER
);
CREATE INDEX IF NOT EXISTS attn_answer_message ON attn_answer(message_id, at);
CREATE INDEX IF NOT EXISTS attn_answer_at ON attn_answer(at);
CREATE INDEX IF NOT EXISTS attn_answer_conv ON attn_answer(conversation_id, at);
CREATE INDEX IF NOT EXISTS attn_answer_author ON attn_answer(author, at);

-- Check-in questions, before the calibration feed took their place (2026-11): kept for the scorecard's days and the
-- answers that name them. Half were picked at random (with the chance each had) and half where the model was least sure.
CREATE TABLE IF NOT EXISTS checkin (
  id          TEXT PRIMARY KEY,
  side        TEXT NOT NULL CHECK (side IN ('sounded', 'quiet', 'foryou')),
  message_id  TEXT NOT NULL,
  item_id     TEXT,                          -- For you: the served item
  arm         TEXT NOT NULL CHECK (arm IN ('random', 'unsure')),
  propensity  REAL NOT NULL,                 -- the chance this one was picked, given its side and day
  pool        INTEGER NOT NULL,              -- how many it was picked from
  live_band   TEXT,                          -- how it was actually sent, as a band
  shadow_band TEXT,                          -- the loudness band beside it
  created_at  INTEGER NOT NULL,
  answer      TEXT,                          -- worth | could_wait | shouldnt | sooner | fine | glad | not
  answered_at INTEGER,
  skipped     INTEGER NOT NULL DEFAULT 0,
  expired_at  INTEGER                        -- dropped unanswered: too old, or past the queue's cap
);
CREATE INDEX IF NOT EXISTS checkin_created ON checkin(created_at);
CREATE INDEX IF NOT EXISTS checkin_message ON checkin(message_id);

-- The calibration feed (feed.ts, docs/notifications.md "The calibration feed"): each message that reached you, once
-- what you did with it is known, scored and drawn as a card, a row or hidden as sure, with the chance it was drawn
-- with (answers are weighted back by it). What you answered, the chances before and after, the parts you said it was
-- wrong about, and when a surprising answer comes back once.
CREATE TABLE IF NOT EXISTS cal_item (
  id              TEXT PRIMARY KEY,
  message_id      TEXT NOT NULL UNIQUE,
  conversation_id TEXT,
  author          TEXT,                      -- the person (else identity) who wrote it
  kind            TEXT NOT NULL CHECK (kind IN ('card', 'row', 'sure')),
  sure_shown      INTEGER NOT NULL DEFAULT 0, -- sure, but shown at random (one in twenty), as a row
  chance          REAL NOT NULL,             -- the chance it was drawn as it was
  score           REAL NOT NULL,             -- worth asking, when drawn
  surprise        REAL NOT NULL,             -- bits
  unsure          REAL NOT NULL,
  p               TEXT NOT NULL,             -- JSON [sound, show, inbox]: the model's chances when drawn
  u               TEXT NOT NULL,             -- JSON: how unsure each is
  loud            REAL NOT NULL,             -- its loudness then
  loud_base       REAL,                      -- its loudness worked out again just before your answer was learned
  did             TEXT NOT NULL,             -- sound | show | inbox: what was done
  you             TEXT,                      -- sound | show | inbox: what you did
  you_what        TEXT,
  held            INTEGER NOT NULL DEFAULT 0, -- a sound held back
  answers         INTEGER NOT NULL DEFAULT 0, -- answers about its person or chat, when drawn
  drawn_at        INTEGER NOT NULL,
  message_ts      INTEGER NOT NULL,
  answer          TEXT,                      -- sound | show | inbox
  answer_id       TEXT,                      -- its attn_answer
  answered_at     INTEGER,
  before          TEXT,
  after           TEXT,                      -- JSON: the chances once the answer was learned
  parts           TEXT,                      -- JSON: the parts you said it was wrong about
  returns_at      INTEGER,                   -- a surprising answer comes back once, then
  settled         TEXT,                      -- keep | once | undo
  skipped         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cal_item_drawn ON cal_item(drawn_at);
CREATE INDEX IF NOT EXISTS cal_item_ts ON cal_item(message_ts);

-- The send queue (sendqueue.ts, docs/sync.md "The send queue"): every chat send from the app, by the app's id for it,
-- then a receipt once a settled row ages out. One worker per conversation sends
-- the oldest open one and nothing behind it until it is sent, failed or cancelled.
CREATE TABLE IF NOT EXISTS send_queue (
  client_id       TEXT PRIMARY KEY,
  seq             INTEGER NOT NULL,             -- the order the hub took it in
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  account_id      TEXT,                         -- the account asked for, if any
  device          TEXT,                         -- the app install that sent it (its own earlier sends never hold it)
  body            TEXT NOT NULL DEFAULT '',
  reply_to        TEXT,
  attachments     TEXT NOT NULL DEFAULT '[]',   -- upload ids
  files           TEXT NOT NULL DEFAULT '[]',   -- their names
  sticker         TEXT,
  voice           TEXT,                         -- JSON VoiceOut
  gif             INTEGER NOT NULL DEFAULT 0,
  view_once       INTEGER NOT NULL DEFAULT 0,
  silent          INTEGER NOT NULL DEFAULT 0,
  no_preview      INTEGER NOT NULL DEFAULT 0,
  mention_replied INTEGER,                      -- 0: a reply without a ping; null: as the network does
  seen_ts         INTEGER,                      -- the newest message you could see when you pressed Send
  seen_id         TEXT,
  seen_seq        INTEGER,                      -- arrival position, retained if the anchor later moves or disappears
  pressed_at      INTEGER NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'held', 'unsure', 'failed', 'cancelled')),
  sent_by         TEXT,                         -- the account that sent it
  native_id       TEXT,
  message_id      TEXT,
  error           TEXT,
  status          INTEGER,                      -- the HTTP status of a refusal, for callers that wait for it
  tries           INTEGER NOT NULL DEFAULT 0,
  hold_reason     TEXT,                         -- JSON SendHold
  hold_until      INTEGER,                      -- the countdown, by the hub's clock
  confirmed       INTEGER NOT NULL DEFAULT 0,   -- you pressed Send on it: no hold check on its next try
  told            INTEGER NOT NULL DEFAULT 0,   -- you were notified that it waits
  files_coming    INTEGER NOT NULL DEFAULT 0,   -- its files are still uploading: it heads its chat until they are in
  cut             TEXT,                         -- it went with its pictures cut as far as they came, at this detail
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS send_queue_open ON send_queue(conversation_id, seq) WHERE state NOT IN ('sent', 'cancelled');
CREATE INDEX IF NOT EXISTS send_queue_state ON send_queue(state, updated_at);
CREATE INDEX IF NOT EXISTS send_queue_seq ON send_queue(seq);
CREATE INDEX IF NOT EXISTS send_queue_sent_message ON send_queue(message_id) WHERE state = 'sent';

-- Long-offline devices may retry after the queue has discarded the body, upload IDs and file names.
CREATE TABLE IF NOT EXISTS send_receipt (
  client_id       TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  state           TEXT NOT NULL CHECK (state IN ('sent', 'cancelled')),
  sent_by         TEXT REFERENCES account(id) ON DELETE SET NULL,
  native_id       TEXT,
  message_id      TEXT,
  seq             INTEGER NOT NULL,
  pressed_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS send_receipt_conv ON send_receipt(conversation_id);
CREATE INDEX IF NOT EXISTS send_receipt_sender ON send_receipt(sent_by);
CREATE INDEX IF NOT EXISTS send_receipt_seq ON send_receipt(seq);
-- Pruning and account cleanup both discard queue rows. Keep the outcome as long as the chat exists.
CREATE TRIGGER IF NOT EXISTS send_queue_settled AFTER DELETE ON send_queue
WHEN old.state IN ('sent', 'cancelled') AND EXISTS (SELECT 1 FROM conversation WHERE id = old.conversation_id) BEGIN
  INSERT INTO send_receipt (client_id, conversation_id, state, sent_by, native_id, message_id, seq, pressed_at, updated_at)
  VALUES (old.client_id, old.conversation_id, old.state, (SELECT id FROM account WHERE id = COALESCE(old.sent_by, old.account_id)),
          old.native_id, old.message_id, old.seq, old.pressed_at, old.updated_at);
END;

-- The echo may have been deleted before the sender reported its ID. Settle through the same
-- receipt trigger even if undoing an import has removed the forgotten message itself.
CREATE TRIGGER IF NOT EXISTS send_queue_forgotten AFTER UPDATE OF state ON send_queue
WHEN new.state = 'sent' AND (EXISTS (SELECT 1 FROM message WHERE id = new.message_id AND deleted = 1)
  OR EXISTS (SELECT 1 FROM message_forget WHERE message_id = new.message_id)) BEGIN
  DELETE FROM send_queue WHERE client_id = new.client_id;
END;

-- Frozen places (docs/servers.md "Frozen archives"): spaces or conversations with no live vantage whose stored
-- messages remain readable and searchable in a read-only archive until rejoined or explicitly deleted.
CREATE TABLE IF NOT EXISTS place_archive (
  kind            TEXT NOT NULL CHECK (kind IN ('space', 'conversation')),
  id              TEXT NOT NULL,
  archived_at     INTEGER NOT NULL,
  last_account_id TEXT,
  reason          TEXT NOT NULL DEFAULT 'left' CHECK (reason IN ('left', 'imported', 'removed')),
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

-- Remembered invite links for rejoining a space or group: populated on join, from About (vanity/permanent links),
-- created right before leaving, or saved by hand. Kept even across leave/rejoin cycles.
CREATE TABLE IF NOT EXISTS place_invite (
  kind       TEXT NOT NULL CHECK (kind IN ('space', 'conversation')),
  id         TEXT NOT NULL,
  url        TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('vanity', 'created', 'existing', 'joined', 'manual')),
  expires_at INTEGER,
  saved_at   INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

-- Persisted compressed rollup snapshots for background analytics (closeness, attention-time, same-person history/ties).
-- Workers read prior snapshots on their read-only connection, apply incremental deltas past the stored watermark, and
-- return the updated snapshot for the hub's main connection to save.
CREATE TABLE IF NOT EXISTS rollup_cache (
  key        TEXT PRIMARY KEY,
  version    INTEGER NOT NULL,
  watermark  TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- ------------------------------------------------------------------ devices (devices.ts)
CREATE TABLE IF NOT EXISTS device (
  id           TEXT PRIMARY KEY,
  label        TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_rule (
  device TEXT NOT NULL,
  scope  TEXT NOT NULL CHECK (scope IN ('network', 'account', 'space', 'conversation')),
  target TEXT NOT NULL,
  level  TEXT NOT NULL CHECK (level IN ('hub', 'mentions', 'none')),
  PRIMARY KEY (device, scope, target)
);

-- ------------------------------------------------------------------ account self and ignores (accountself.ts)
CREATE TABLE IF NOT EXISTS account_self (
  account_id          TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  notices             TEXT,
  presence            TEXT,
  folders             TEXT,
  privacy             TEXT,
  folders_imported_at INTEGER,
  dnd_quiet           INTEGER NOT NULL DEFAULT 0,
  dnd_restore         TEXT
) WITHOUT ROWID;
-- Whom each account ignores on its network (the `ignored` events): the whole list each time.
CREATE TABLE IF NOT EXISTS person_ignore (
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  identity_id TEXT NOT NULL,
  PRIMARY KEY (account_id, identity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS person_ignore_identity ON person_ignore(identity_id);

-- ------------------------------------------------------------------ requests, relationships and pace (add.ts)
CREATE TABLE IF NOT EXISTS add_request (
  id             TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  native_id      TEXT NOT NULL,
  kind           TEXT NOT NULL,
  from_id        TEXT,
  target_kind    TEXT,
  target_native  TEXT,
  target_id      TEXT,
  target_name    TEXT,
  target_members INTEGER,
  ts             INTEGER NOT NULL,
  answers        TEXT NOT NULL,
  warning        TEXT,                       -- the network's words when it flagged a request
  spam            INTEGER NOT NULL DEFAULT 0, -- filed as spam (RequestFact.spam): never notifies
  for_others      INTEGER NOT NULL DEFAULT 0, -- someone else answers it (RequestFact.forOthers): shown, never notified
  other_approvers TEXT,                       -- JSON { ids, total } of other admins/moderators who can answer, or NULL
  resolution      TEXT,                       -- 'accepted' | 'declined' | 'blocked' | 'gone' once closed; NULL while open
  resolved_at     INTEGER,                    -- epoch ms when closed; NULL while open
  preview         TEXT,                       -- saved message snippet for a message request
  UNIQUE (account_id, native_id)
);
CREATE INDEX IF NOT EXISTS add_request_target ON add_request(target_id);
CREATE INDEX IF NOT EXISTS add_request_ts ON add_request(ts DESC);
CREATE INDEX IF NOT EXISTS add_request_open ON add_request(resolved_at) WHERE resolved_at IS NULL;
-- Each account's list: friends, requests it sent, blocks, contacts, follows (the relationships events).
CREATE TABLE IF NOT EXISTS person_link (
  account_id   TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  identity_id  TEXT NOT NULL,
  relationship TEXT NOT NULL,
  since        INTEGER,
  PRIMARY KEY (account_id, identity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS person_link_identity ON person_link(identity_id);
CREATE INDEX IF NOT EXISTS person_link_requested ON person_link(relationship) WHERE relationship = 'requested';
CREATE TABLE IF NOT EXISTS add_pace (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS add_pace_at ON add_pace(account_id, kind, at);
-- Requests the hub has judged for a notification, once each (requestnotify.ts). Kept a while after they go, so one
-- that comes back is not news again.
CREATE TABLE IF NOT EXISTS add_request_seen (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  native_id  TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (account_id, native_id)
) WITHOUT ROWID;

-- ------------------------------------------------------------------ calls and voice channels (callstate.ts)
CREATE TABLE IF NOT EXISTS call_log (
  id                  TEXT PRIMARY KEY,
  account_id          TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  native_id           TEXT NOT NULL,
  conversation_id     TEXT NOT NULL,
  conversation_native TEXT NOT NULL,
  caller_id           TEXT,
  started_at          INTEGER NOT NULL,
  state               TEXT NOT NULL,
  rings_self          INTEGER NOT NULL DEFAULT 0,
  rang_self           INTEGER NOT NULL DEFAULT 0,
  outgoing            INTEGER NOT NULL DEFAULT 0,
  video               INTEGER NOT NULL DEFAULT 0,
  participants        TEXT NOT NULL DEFAULT '[]',
  outcome             TEXT,
  answered_at         INTEGER,
  ended_at            INTEGER,
  message_id          TEXT,
  alerted_at          INTEGER,
  declined_at         INTEGER,
  heard_at            INTEGER NOT NULL,
  UNIQUE (account_id, native_id)
);
CREATE INDEX IF NOT EXISTS call_log_caller ON call_log(caller_id, started_at);
CREATE INDEX IF NOT EXISTS call_log_state ON call_log(state, heard_at);
CREATE INDEX IF NOT EXISTS call_log_conversation ON call_log(conversation_id, started_at);
-- Who is in each voice channel now, as last heard (adversarial `voice` only).
CREATE TABLE IF NOT EXISTS voice_member (
  conversation_id TEXT NOT NULL,
  identity_id     TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  flags           TEXT NOT NULL DEFAULT '{}',
  since           INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, identity_id)
);
CREATE TABLE IF NOT EXISTS voice_channel (
  conversation_id TEXT PRIMARY KEY,
  status          TEXT,
  at              INTEGER NOT NULL
);

-- ------------------------------------------------------------------ stories (media.ts)
-- Stories as each account heard them: a story two accounts both see is kept once per account.
CREATE TABLE IF NOT EXISTS story (
  id              TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  native_id       TEXT NOT NULL,
  author_id       TEXT NOT NULL,
  conversation_id TEXT,
  ts              INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  data            TEXT NOT NULL,
  viewed          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (id, account_id)
);
CREATE INDEX IF NOT EXISTS story_author ON story(author_id, expires_at);
CREATE INDEX IF NOT EXISTS story_conversation ON story(conversation_id, expires_at);

-- ------------------------------------------------------------------ polls (polls.ts)
CREATE TABLE IF NOT EXISTS poll_state (
  message_id TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  counts     TEXT,
  voters     INTEGER,
  mine       TEXT,
  ended      INTEGER NOT NULL DEFAULT 0,
  at         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS poll_vote (
  message_id  TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  identity_id TEXT NOT NULL,
  options     TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (message_id, identity_id)
);
CREATE INDEX IF NOT EXISTS poll_vote_identity_at ON poll_vote(identity_id, at);

-- ------------------------------------------------------------------ saved messages and reminders (saved.ts)
CREATE TABLE IF NOT EXISTS saved_message (
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL,
  conversation_id TEXT,
  saved_at        INTEGER NOT NULL,
  due_at          INTEGER,
  note            TEXT,
  summary         TEXT,
  PRIMARY KEY (account_id, message_id)
);
CREATE INDEX IF NOT EXISTS saved_message_msg ON saved_message(message_id);

-- ------------------------------------------------------------------ send later (sendlater.ts)
CREATE TABLE IF NOT EXISTS send_later (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  body            TEXT NOT NULL,
  reply_to        TEXT,
  attachments     TEXT NOT NULL DEFAULT '[]',
  files           TEXT NOT NULL DEFAULT '[]',
  silent          INTEGER NOT NULL DEFAULT 0,
  no_preview      INTEGER NOT NULL DEFAULT 0,
  mention         INTEGER,
  due_at          INTEGER NOT NULL,
  state           TEXT NOT NULL,
  note            TEXT,
  message_id      TEXT,
  created_at      INTEGER NOT NULL,
  done_at         INTEGER,
  trigger_json    TEXT,
  repeat_json     TEXT,
  conditions_json TEXT,
  stop_on_json    TEXT,
  on_miss         TEXT,
  confirm         INTEGER NOT NULL DEFAULT 0,
  expires_at      INTEGER,
  armed_at        INTEGER,
  sent_count      INTEGER NOT NULL DEFAULT 0,
  last_sent_at    INTEGER,
  trigger_msg_id  TEXT
);
CREATE INDEX IF NOT EXISTS send_later_due ON send_later (state, due_at);
CREATE INDEX IF NOT EXISTS send_later_conv ON send_later (state, conversation_id);

-- Only the current scheduled occurrence needs a checkpoint. A completed occurrence advances sent_count
-- in the same write that forgets its batches. A cancelled schedule takes the checkpoint with it.
CREATE TABLE IF NOT EXISTS send_later_progress (
  schedule_id TEXT PRIMARY KEY REFERENCES send_later(id) ON DELETE CASCADE,
  batch_size  INTEGER NOT NULL,
  next_batch  INTEGER NOT NULL DEFAULT 0,
  message_id  TEXT,
  in_flight   INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS send_later_advance AFTER UPDATE OF sent_count ON send_later
WHEN new.sent_count <> old.sent_count BEGIN
  DELETE FROM send_later_progress WHERE schedule_id = old.id;
END;

-- One pending delivery per waiting rule and first live arrival. Never copy the message body.
CREATE TABLE IF NOT EXISTS send_later_arrival (
  message_id   TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  schedule_id  TEXT NOT NULL REFERENCES send_later(id) ON DELETE CASCADE,
  received_at  INTEGER NOT NULL,
  recovered    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, schedule_id)
);
CREATE INDEX IF NOT EXISTS send_later_arrival_rule ON send_later_arrival(schedule_id);
-- A rule that left waiting or was rearmed cannot consume its previous arrivals, even within one clock tick.
CREATE TRIGGER IF NOT EXISTS send_later_disarm AFTER UPDATE ON send_later
WHEN new.state <> 'waiting' OR new.armed_at IS NOT old.armed_at OR new.due_at <> old.due_at
  OR new.expires_at IS NOT old.expires_at OR new.repeat_json IS NOT old.repeat_json
  OR new.trigger_json IS NOT old.trigger_json OR new.conditions_json IS NOT old.conditions_json
  OR new.stop_on_json IS NOT old.stop_on_json BEGIN
  DELETE FROM send_later_arrival WHERE schedule_id = old.id;
END;
-- Drop a pending trigger if the message changes before the scheduler sees it.
CREATE TRIGGER IF NOT EXISTS send_later_withdraw AFTER UPDATE OF body, edited_ts, conversation_id, deleted ON message
WHEN new.body IS NOT old.body OR new.edited_ts IS NOT old.edited_ts OR new.conversation_id <> old.conversation_id OR new.deleted = 1 BEGIN
  DELETE FROM send_later_arrival WHERE message_id = old.id;
END;

-- ------------------------------------------------------------------ scheduled events and space gates (servers.ts)
CREATE TABLE IF NOT EXISTS scheduled_event (
  id         TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  space_id   TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id, account_id)
);
CREATE INDEX IF NOT EXISTS scheduled_event_space ON scheduled_event(space_id);
CREATE TABLE IF NOT EXISTS space_gate (
  space_id   TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, account_id)
);

-- ------------------------------------------------------------------ activities and surfaces (surfaces.ts)
-- The apps running in a conversation, as each account that sees it last said.
CREATE TABLE IF NOT EXISTS activity_now (
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  app             TEXT NOT NULL,
  name            TEXT,
  icon            TEXT,
  participants    TEXT NOT NULL DEFAULT '[]',
  at              INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, account_id, app)
);
CREATE INDEX IF NOT EXISTS activity_now_account ON activity_now(account_id);
-- The app each account's own client has open, and where on its screen.
CREATE TABLE IF NOT EXISTS activity_surface (
  account_id      TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  app             TEXT NOT NULL,
  name            TEXT,
  rect            TEXT,
  screen          TEXT,
  covered         INTEGER NOT NULL DEFAULT 0,
  at              INTEGER NOT NULL
);

-- ------------------------------------------------------------------ threads and forums (threads.ts)
CREATE TABLE IF NOT EXISTS thread_info (
  conversation_id TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  data            TEXT NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, account_id)
);
CREATE TABLE IF NOT EXISTS forum_info (
  conversation_id TEXT PRIMARY KEY,
  data            TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ------------------------------------------------------------------ timelines, feeds and post drafts (timelines.ts)
CREATE TABLE IF NOT EXISTS feed_item (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  feed       TEXT NOT NULL,
  post_id    TEXT NOT NULL,
  message_id TEXT NOT NULL,
  pos        REAL NOT NULL,
  item       TEXT NOT NULL,
  seen_at    INTEGER NOT NULL,
  PRIMARY KEY (account_id, feed, post_id)
);
CREATE INDEX IF NOT EXISTS feed_item_order ON feed_item(feed, pos DESC);
CREATE INDEX IF NOT EXISTS feed_item_message ON feed_item(message_id);
CREATE TABLE IF NOT EXISTS feed_read (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  feed       TEXT NOT NULL,
  top        TEXT,
  bottom     TEXT,
  read_at    INTEGER,
  PRIMARY KEY (account_id, feed)
);
CREATE TABLE IF NOT EXISTS post_group (
  message_id TEXT PRIMARY KEY,
  grp        TEXT NOT NULL,
  account_id TEXT NOT NULL,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS post_group_grp ON post_group(grp);
CREATE TABLE IF NOT EXISTS feed_mix (
  id      TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  ord     TEXT NOT NULL,
  shares  TEXT NOT NULL,
  made_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS post_draft (
  id           TEXT PRIMARY KEY,
  body         TEXT NOT NULL,
  scheduled_at INTEGER,
  failed       TEXT,
  updated_at   INTEGER NOT NULL
);

-- ------------------------------------------------------------------ hindsight session & delay feedback (hindsight.ts)
-- Blind in-chat EVOI questions (never notified): 80% high-EVOI active learning, 20% uniform audit for unbiased RoA.
CREATE TABLE IF NOT EXISTS session_feedback (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('session', 'delay')),
  conversation_id  TEXT NOT NULL,
  person_key       TEXT,
  visit_id         TEXT,
  message_id       TEXT,
  actual_min       REAL NOT NULL,
  pred_min         REAL,
  delay_min        REAL,
  pred_mult        REAL NOT NULL,
  evoi_min         REAL NOT NULL,
  uncertainty_drop REAL NOT NULL,
  sample_prob      REAL NOT NULL,
  sample_kind      TEXT NOT NULL CHECK (sample_kind IN ('active', 'uniform_audit')),
  created_at       INTEGER NOT NULL,
  shown_at         INTEGER,
  rating           TEXT CHECK (rating IN ('more', 'worth', 'less', 'waste', 'interrupt', 'fine_later')),
  rated_at         INTEGER,
  dismissed_at     INTEGER
);
CREATE INDEX IF NOT EXISTS session_feedback_pending ON session_feedback(conversation_id, created_at) WHERE rated_at IS NULL AND dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS session_feedback_person ON session_feedback(person_key) WHERE person_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS session_feedback_rated ON session_feedback(rated_at) WHERE rated_at IS NOT NULL;

-- A measurement is a log adjustment relative to the message prior. One source can teach several
-- subjects/aspects. A correction withdraws the old projections, independently of Forget/Allow.
CREATE TABLE IF NOT EXISTS evidence (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('chat', 'person', 'topic', 'sender', 'place')),
  subject_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK (aspect IN ('worth', 'urgency', 'timing')),
  value REAL NOT NULL,
  weight REAL NOT NULL CHECK (weight > 0),
  source TEXT NOT NULL,
  message_id TEXT,
  revoked_at INTEGER,
  source_key TEXT,
  expires_at INTEGER,
  ambient INTEGER NOT NULL DEFAULT 0,
  withdrawn INTEGER NOT NULL DEFAULT 0,
  UNIQUE (source_key, subject_kind, subject_id, aspect, ambient)
);
CREATE INDEX IF NOT EXISTS evidence_subject ON evidence(subject_kind, subject_id, aspect) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS evidence_allow ON evidence(subject_id);
CREATE INDEX IF NOT EXISTS evidence_message ON evidence(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS evidence_at ON evidence(at);
CREATE TABLE IF NOT EXISTS evidence_rejection (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Dirty source ids survive a crash and writes by a rolled-back hub. Coalesce a mark and its
-- mirrored answer before projecting either. No application-defined SQL functions on old writes.
CREATE TABLE IF NOT EXISTS evidence_pending (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY(kind, id)
);
-- Also honor erasure by an older binary during a code-only rollback.
CREATE TRIGGER IF NOT EXISTS evidence_erase_topics AFTER INSERT ON message_forget BEGIN
  DELETE FROM evidence WHERE message_id = new.message_id AND subject_kind = 'topic';
END;
CREATE TRIGGER IF NOT EXISTS evidence_answer_insert AFTER INSERT ON attn_answer BEGIN
  INSERT INTO evidence_pending VALUES ('answer', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_answer_update AFTER UPDATE OF answer, reason, scope, parts, wait, until, at, author, conversation_id ON attn_answer BEGIN
  INSERT INTO evidence_pending VALUES ('answer', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_answer_delete AFTER DELETE ON attn_answer BEGIN
  INSERT INTO evidence_pending VALUES ('answer', old.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
  INSERT INTO evidence_pending SELECT 'mark', old.message_id WHERE old.message_id IS NOT NULL ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_rating_insert AFTER INSERT ON session_feedback WHEN new.rated_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('session', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_rating_update AFTER UPDATE OF rating, rated_at ON session_feedback BEGIN
  INSERT INTO evidence_pending VALUES ('session', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_rating_delete AFTER DELETE ON session_feedback WHEN old.rated_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('session', old.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_triage_insert AFTER INSERT ON triage WHEN new.marked_at IS NOT NULL OR new.feedback IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_triage_update AFTER UPDATE OF feedback, feedback_at, alert_mark, less_mark, marked_at ON triage BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_triage_delete AFTER DELETE ON triage WHEN old.marked_at IS NOT NULL OR old.feedback IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', old.message_id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notice_insert AFTER INSERT ON notice WHEN new.marked_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notice_update AFTER UPDATE OF alert_mark, less_mark, marked_at ON notice BEGIN
  INSERT INTO evidence_pending VALUES ('mark', new.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notice_delete AFTER DELETE ON notice WHEN old.marked_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending VALUES ('mark', old.id) ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notification_insert AFTER INSERT ON notification WHEN new.tapped_at IS NOT NULL OR new.dismissed_at IS NOT NULL OR new.replied_at IS NOT NULL OR new.visible_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending SELECT 'outcome', new.message_id WHERE new.message_id IS NOT NULL ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notification_update AFTER UPDATE OF tapped_at, dismissed_at, replied_at, visible_at, accepted, delivered_at, shown_at ON notification
WHEN new.tapped_at IS NOT NULL OR new.dismissed_at IS NOT NULL OR new.replied_at IS NOT NULL OR new.visible_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending SELECT 'outcome', new.message_id WHERE new.message_id IS NOT NULL ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
CREATE TRIGGER IF NOT EXISTS evidence_notification_delete AFTER DELETE ON notification WHEN old.tapped_at IS NOT NULL OR old.dismissed_at IS NOT NULL OR old.replied_at IS NOT NULL OR old.visible_at IS NOT NULL BEGIN
  INSERT INTO evidence_pending SELECT 'outcome', old.message_id WHERE old.message_id IS NOT NULL ON CONFLICT DO UPDATE SET rowid = excluded.rowid;
END;
