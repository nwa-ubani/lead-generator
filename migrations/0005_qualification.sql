-- Qualification pipeline: classification, hard eligibility, identity, opportunity merging, research state, contact routes, queues.
-- Nothing is deleted. Original evidence columns are untouched; rejected records stay with their reason.
ALTER TABLE prospects ADD COLUMN result_class TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN class_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN queue TEXT NOT NULL DEFAULT 'research';
ALTER TABLE prospects ADD COLUMN eligibility TEXT NOT NULL DEFAULT 'check';
ALTER TABLE prospects ADD COLUMN reject_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN reject_stage TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN prev_status TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN identity_name TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN identity_confidence TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN identity_basis TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN opp_group INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN dup_sources TEXT NOT NULL DEFAULT '[]';
ALTER TABLE prospects ADD COLUMN employment TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN geo_status TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN geo_detail TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN contact_route TEXT NOT NULL DEFAULT 'none';
ALTER TABLE prospects ADD COLUMN contact_detail TEXT NOT NULL DEFAULT '';
ALTER TABLE prospects ADD COLUMN email_kind TEXT NOT NULL DEFAULT '';          -- published | guessed | verified | ''
ALTER TABLE prospects ADD COLUMN research_state TEXT NOT NULL DEFAULT 'pending'; -- pending | done | failed | skipped
ALTER TABLE prospects ADD COLUMN researched_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN research_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE prospects ADD COLUMN dim_relevance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN dim_intent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN dim_commercial INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN dim_confidence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN next_action TEXT NOT NULL DEFAULT '';
CREATE INDEX prospects_queue ON prospects(queue, priority_score DESC);
CREATE INDEX prospects_fingerprint ON prospects(fingerprint);

ALTER TABLE search_usage ADD COLUMN research_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discovery_runs ADD COLUMN research_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discovery_runs ADD COLUMN classes TEXT NOT NULL DEFAULT '{}';
ALTER TABLE discovery_runs ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0;

-- Every search result is logged here, whatever happened to it.
CREATE TABLE raw_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT '',
  result_class TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',      -- prospect | merged | rejected | source
  reason TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT '',
  prospect_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX raw_results_decision ON raw_results(decision, created_at DESC);

-- Records that already moved past discovery keep their place; rejected ones keep their note as the reason.
UPDATE prospects SET queue='rejected', reject_reason=review_note, reject_stage='earlier' WHERE status IN ('rejected','duplicate');
UPDATE prospects SET queue='contactable', research_state='skipped' WHERE status NOT IN ('discovered','needs_contact','qualified','rejected','duplicate');
