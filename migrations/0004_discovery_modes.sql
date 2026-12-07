-- Six discovery modes, separate explicit/inferred/recovery qualification tracks, plain-language problem phrases.
ALTER TABLE offers ADD COLUMN problem_phrases TEXT NOT NULL DEFAULT '[]';
ALTER TABLE prospects ADD COLUMN discovery_mode TEXT NOT NULL DEFAULT 'explicit';
ALTER TABLE prospects ADD COLUMN track TEXT NOT NULL DEFAULT 'explicit';   -- explicit | inferred | recovery
ALTER TABLE prospects ADD COLUMN intent_score INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN inferred_score INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prospects ADD COLUMN mode_data TEXT NOT NULL DEFAULT '{}';
ALTER TABLE discovery_runs ADD COLUMN modes TEXT NOT NULL DEFAULT '[]';
UPDATE prospects SET intent_score = score WHERE intent_score = 0;
CREATE INDEX prospects_track ON prospects(track, priority_score DESC);
