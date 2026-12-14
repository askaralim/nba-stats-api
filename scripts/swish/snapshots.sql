-- Run as swish_admin. No changes to existing game facts or published content.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'swish' OR current_user <> 'swish_admin' THEN
    RAISE EXCEPTION 'Expected swish_admin on swish';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS swish_v1.nba_snapshots (
  kind text NOT NULL,
  entity_id text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) IN ('object','array')),
  fetched_at timestamptz NOT NULL,
  PRIMARY KEY (kind, entity_id)
);
GRANT USAGE ON SCHEMA swish_v1 TO swish_collector;
GRANT SELECT ON swish_v1.league_seasons TO swish_collector;
GRANT SELECT, INSERT, UPDATE ON swish_v1.nba_snapshots TO swish_collector;
GRANT SELECT ON swish_v1.nba_snapshots TO swish_api;
COMMIT;
