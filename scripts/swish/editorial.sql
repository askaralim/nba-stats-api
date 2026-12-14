-- Apply to the Swish RDS before deploying the API. No changes to game facts.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'swish' OR current_user <> 'swish_admin' THEN
    RAISE EXCEPTION 'Expected swish_admin on swish';
  END IF;
END $$;

-- A final may be confirmed by ESPN before the collector imports the game.
CREATE TABLE IF NOT EXISTS swish_v1.ai_editorial (
  content_key text PRIMARY KEY CHECK (content_key ~ '^(game:[0-9]+|brief:[0-9]+:[0-9]+)$'),
  body text NOT NULL CHECK (length(trim(body)) > 0),
  model text NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT, INSERT ON swish_v1.ai_editorial TO swish_api;
COMMIT;
