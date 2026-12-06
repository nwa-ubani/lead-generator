-- GetMyNextCustomer V3.1 schema (Cloudflare D1 / SQLite)

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  pw_salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE rate_limits (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

-- Key/value settings. Secret values are AES-GCM encrypted (enc = 1).
CREATE TABLE settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  enc INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Cloud copy of the V2 seller workspace (offer, opportunities, ledger).
CREATE TABLE workspace (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

-- Prospects found by the discovery engine (or added manually).
CREATE TABLE prospects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  contact_role TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  contact_source_url TEXT NOT NULL DEFAULT '',
  other_channels TEXT NOT NULL DEFAULT '[]',
  source_url TEXT NOT NULL,
  source_title TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  intent_signals TEXT NOT NULL DEFAULT '[]',
  facts TEXT NOT NULL DEFAULT '[]',
  assumptions TEXT NOT NULL DEFAULT '[]',
  availability TEXT NOT NULL DEFAULT 'unknown',
  audience_summary TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  segment TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  score_breakdown TEXT NOT NULL DEFAULT '{}',
  analysis TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'discovered',
  origin TEXT NOT NULL DEFAULT 'tavily',
  review_note TEXT NOT NULL DEFAULT '',
  quote_amount REAL NOT NULL DEFAULT 0,
  paid_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX prospects_source ON prospects(source_url);
CREATE INDEX prospects_domain ON prospects(domain);
CREATE INDEX prospects_email ON prospects(contact_email);
CREATE INDEX prospects_status ON prospects(status, score DESC);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                 -- initial | followup | reply
  sequence_no INTEGER NOT NULL DEFAULT 0,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval',
  -- pending_approval | scheduled | sending | sent | failed | uncertain | cancelled | blocked
  drafted_by TEXT NOT NULL DEFAULT 'rules',   -- rules | ai | human
  requires_human INTEGER NOT NULL DEFAULT 0,
  human_reason TEXT NOT NULL DEFAULT '',
  scheduled_at INTEGER NOT NULL DEFAULT 0,
  approved_at INTEGER NOT NULL DEFAULT 0,
  approved_by TEXT NOT NULL DEFAULT '',
  sent_at INTEGER NOT NULL DEFAULT 0,
  zoho_message_id TEXT NOT NULL DEFAULT '',
  zoho_thread_id TEXT NOT NULL DEFAULT '',
  parent_message_id INTEGER NOT NULL DEFAULT 0,
  threaded INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX messages_status ON messages(status, scheduled_at);
CREATE INDEX messages_prospect ON messages(prospect_id);
-- One live initial message per prospect, ever (duplicate prevention at the database level).
CREATE UNIQUE INDEX messages_one_initial ON messages(prospect_id) WHERE kind = 'initial' AND status NOT IN ('cancelled','blocked','failed');
CREATE UNIQUE INDEX messages_one_followup ON messages(prospect_id, sequence_no) WHERE kind = 'followup' AND status NOT IN ('cancelled','blocked','failed');

-- Mail seen in the Zoho mailbox (Inbox and Sent).
CREATE TABLE mail_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  zoho_message_id TEXT NOT NULL,
  folder TEXT NOT NULL,               -- inbox | sent
  from_addr TEXT NOT NULL DEFAULT '',
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL DEFAULT 0,
  classification TEXT NOT NULL DEFAULT '',   -- reply | decline | unsubscribe | bounce | auto_reply | other
  prospect_id INTEGER NOT NULL DEFAULT 0,
  handled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (folder, zoho_message_id)
);
CREATE INDEX mail_events_from ON mail_events(from_addr);
CREATE INDEX mail_events_to ON mail_events(to_addr);

CREATE TABLE suppressions (
  value TEXT PRIMARY KEY,             -- email address or @domain
  kind TEXT NOT NULL,                 -- email | domain
  reason TEXT NOT NULL,               -- replied | declined | bounced | unsubscribed | manual
  source TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE sync_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE search_usage (
  day TEXT PRIMARY KEY,
  credits INTEGER NOT NULL
);

CREATE TABLE discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  queries TEXT NOT NULL,
  credits_used INTEGER NOT NULL DEFAULT 0,
  results_seen INTEGER NOT NULL DEFAULT 0,
  new_prospects INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE sales_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  type TEXT NOT NULL,                 -- quote | accepted | payment | won | lost | note
  amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  event TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX audit_at ON audit_log(at DESC);

-- V2 buyer marketplace (public by design; buyers use private inbox keys).
CREATE TABLE market_requests (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  location TEXT NOT NULL,
  budget REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL,
  deadline TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  expires TEXT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE market_proposals (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  seller TEXT NOT NULL,
  contact TEXT NOT NULL,
  text TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL,
  created TEXT NOT NULL,
  seller_hash TEXT NOT NULL,
  UNIQUE (request_id, seller_hash)
);
CREATE TABLE market_replies (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  body TEXT NOT NULL,
  decision TEXT NOT NULL,
  created TEXT NOT NULL
);
