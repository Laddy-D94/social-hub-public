-- social-inbox schema (DESIGN.md v0.1). Isolated from memory-search / User Memory.
-- Tables use si_ prefix. Timestamps are Unix epoch milliseconds.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS si_accounts (
  id TEXT PRIMARY KEY,
  spoke TEXT NOT NULL CHECK (spoke IN ('gmail', 'x', 'telegram', 'gmessages', 'android_notif')),
  external_account_key TEXT NOT NULL,
  handle TEXT,
  display_name TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'needs_reauth', 'disabled')),
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (spoke, external_account_key)
);

CREATE TABLE IF NOT EXISTS si_threads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES si_accounts(id),
  spoke_thread_key TEXT NOT NULL,
  title TEXT,
  participants_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'muted', 'archived', 'spam')),
  lane TEXT NOT NULL DEFAULT 'social' CHECK (lane IN ('social', 'job', 'noise')),
  last_inbound_at INTEGER,
  last_outbound_at INTEGER,
  unread_count INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, spoke_thread_key)
);

CREATE TABLE IF NOT EXISTS si_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES si_threads(id),
  account_id TEXT NOT NULL REFERENCES si_accounts(id),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  spoke_message_key TEXT NOT NULL,
  sender_handle TEXT,
  body_text TEXT,
  body_html TEXT,
  attachments_json TEXT,
  sent_at INTEGER,
  received_at INTEGER,
  draft_id TEXT,
  raw_ref TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, spoke_message_key)
);

CREATE TABLE IF NOT EXISTS si_drafts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES si_threads(id),
  account_id TEXT NOT NULL REFERENCES si_accounts(id),
  in_reply_to_message_id TEXT,
  body_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending_review', 'approved', 'rejected', 'sending', 'sent', 'failed', 'cancelled'
  )),
  created_by TEXT NOT NULL CHECK (created_by IN ('social_desk', 'laine', 'system')),
  review_note TEXT,
  approved_at INTEGER,
  approved_by TEXT,
  send_requested_at INTEGER,
  spoke_send_result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (approved_at IS NULL OR status IN ('approved', 'sending', 'sent', 'failed')),
  CHECK (
    (approved_at IS NULL AND approved_by IS NULL)
    OR (approved_at IS NOT NULL AND approved_by IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS si_actions (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_type TEXT CHECK (entity_type IN ('thread', 'message', 'draft', 'account')),
  entity_id TEXT,
  account_id TEXT,
  payload_json TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('spoke', 'social_desk', 'laine', 'system')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS si_spoke_cursors (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES si_accounts(id),
  spoke TEXT NOT NULL CHECK (spoke IN ('gmail', 'x', 'telegram', 'gmessages', 'android_notif')),
  cursor_key TEXT NOT NULL,
  cursor_value TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, cursor_key)
);

CREATE TABLE IF NOT EXISTS si_inbox_rules (
  id TEXT PRIMARY KEY,
  spoke TEXT CHECK (spoke IS NULL OR spoke IN ('gmail', 'x', 'telegram', 'gmessages', 'android_notif')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  match_json TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('lane', 'drop')),
  lane TEXT CHECK (lane IS NULL OR lane IN ('social', 'job', 'noise')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (name)
);

CREATE INDEX IF NOT EXISTS si_threads_open_social_idx
  ON si_threads (lane, status, last_inbound_at DESC);

CREATE INDEX IF NOT EXISTS si_messages_thread_idx
  ON si_messages (thread_id, created_at);

CREATE INDEX IF NOT EXISTS si_drafts_thread_idx
  ON si_drafts (thread_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS si_actions_entity_idx
  ON si_actions (entity_type, entity_id, created_at);

CREATE INDEX IF NOT EXISTS si_inbox_rules_priority_idx
  ON si_inbox_rules (enabled, priority);
