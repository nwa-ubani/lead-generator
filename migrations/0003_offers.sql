-- Multiple independent products and service offers, each with its own discovery and sales settings.
CREATE TABLE offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',          -- active | paused
  description TEXT NOT NULL DEFAULT '',
  problem TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  icp TEXT NOT NULL DEFAULT '',
  industries TEXT NOT NULL DEFAULT '[]',
  decision_makers TEXT NOT NULL DEFAULT '[]',
  buying_signals TEXT NOT NULL DEFAULT '[]',
  search_phrases TEXT NOT NULL DEFAULT '[]',
  negative_keywords TEXT NOT NULL DEFAULT '[]',
  price_from REAL NOT NULL DEFAULT 0,
  min_deal REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  deposit_pct INTEGER NOT NULL DEFAULT 50,
  delivery_time TEXT NOT NULL DEFAULT '',
  weekly_capacity TEXT NOT NULL DEFAULT '',
  proof TEXT NOT NULL DEFAULT '',
  proof_urls TEXT NOT NULL DEFAULT '[]',
  channel TEXT NOT NULL DEFAULT 'Email',
  exclusions TEXT NOT NULL DEFAULT '[]',
  deal_type TEXT NOT NULL DEFAULT 'either',       -- one_off | retainer | either
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX offers_name ON offers(name);

ALTER TABLE prospects ADD COLUMN offer_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN offer_match TEXT NOT NULL DEFAULT '[]';
ALTER TABLE prospects ADD COLUMN priority_score INTEGER NOT NULL DEFAULT 0;
UPDATE prospects SET priority_score = score WHERE priority_score = 0;
ALTER TABLE messages ADD COLUMN offer_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discovery_runs ADD COLUMN offer_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE discovery_runs ADD COLUMN strategy TEXT NOT NULL DEFAULT '';
CREATE INDEX prospects_priority ON prospects(priority_score DESC, score DESC);
