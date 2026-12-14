-- psql only. Keep v1 writes separate from the collector's read-only game facts.
\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'swish' OR current_user <> 'swish_admin' THEN
    RAISE EXCEPTION 'Expected swish_admin on swish';
  END IF;
END $$;
CREATE SCHEMA swish_v1;
SET LOCAL search_path = swish_v1;
\ir ../../migrations/001_create_news_table.sql
\ir ../../migrations/003_create_push_tokens.sql
\ir ../../migrations/005_teams.sql
\ir ../../migrations/006_standings_entries.sql
\ir ../../migrations/007_player_leaders.sql
CREATE TABLE league_seasons (
  season_year int PRIMARY KEY, is_current boolean NOT NULL, display_name text NOT NULL,
  season_type smallint NOT NULL, season_name text NOT NULL, abbreviation text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX league_seasons_current ON league_seasons (is_current) WHERE is_current;
INSERT INTO league_seasons (season_year,is_current,display_name,season_type,season_name,abbreviation)
VALUES (2027,true,'2026-27',2,'Regular Season','regular');
GRANT USAGE ON SCHEMA swish_v1 TO swish_api;
GRANT SELECT ON ALL TABLES IN SCHEMA swish_v1 TO swish_api;
GRANT INSERT, UPDATE ON teams, news, push_tokens, standings_snapshot_meta, player_leaders_snapshot_meta TO swish_api;
GRANT INSERT, UPDATE, DELETE ON standings_entries, player_leaders_entries, standings_snapshot_meta, player_leaders_snapshot_meta TO swish_api;
GRANT USAGE ON SEQUENCE push_tokens_id_seq TO swish_api;
COMMIT;
