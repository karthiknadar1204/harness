CREATE TABLE model_events (
  turn_id TEXT PRIMARY KEY REFERENCES turns(id),
  kind TEXT NOT NULL CHECK (kind IN ('legacy', 'selected', 'retained', 'changed')),
  snapshot TEXT CHECK (json_valid(snapshot)),
  digest TEXT,
  CHECK ((kind = 'legacy') = (snapshot IS NULL)),
  CHECK ((snapshot IS NULL) = (digest IS NULL))
) STRICT;

INSERT INTO model_events (turn_id, kind)
SELECT id, 'legacy' FROM turns;
