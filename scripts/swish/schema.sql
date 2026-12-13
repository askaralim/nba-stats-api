-- Apply only to the dedicated Swish database. Do not run the legacy migration batch.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'swish' OR current_user <> 'swish_admin' THEN
    RAISE EXCEPTION 'Expected swish_admin on swish';
  END IF;
END $$;

CREATE TABLE teams (
  espn_team_id varchar(32) PRIMARY KEY,
  abbreviation varchar(10) NOT NULL,
  name varchar(128) NOT NULL,
  slug varchar(64), city varchar(128), logo_url text,
  fetched_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE players (
  player_id text PRIMARY KEY, name text NOT NULL, position text, headshot text
);
CREATE TABLE games (
  game_id text PRIMARY KEY, season_end_year smallint NOT NULL, phase smallint NOT NULL,
  day_et date NOT NULL, start_at timestamptz NOT NULL, status text NOT NULL,
  away_id text NOT NULL REFERENCES teams, home_id text NOT NULL REFERENCES teams,
  away_score smallint NOT NULL, home_score smallint NOT NULL, periods jsonb NOT NULL,
  event_quality text NOT NULL, highlights jsonb NOT NULL CHECK (jsonb_array_length(highlights)<=3),
  synced_at timestamptz NOT NULL DEFAULT now(), CHECK (away_id <> home_id)
);
CREATE INDEX games_day ON games(day_et,start_at);
CREATE TABLE team_games (
  game_id text REFERENCES games, team_id text REFERENCES teams,
  pts smallint NOT NULL, fgm smallint NOT NULL, fga smallint NOT NULL,
  tpm smallint NOT NULL, tpa smallint NOT NULL, ftm smallint NOT NULL, fta smallint NOT NULL,
  reb smallint, oreb smallint, dreb smallint, ast smallint, stl smallint, blk smallint,
  tov smallint, pf smallint, points_conceded_off_turnovers smallint,
  fast_break smallint, paint smallint, largest_lead smallint,
  PRIMARY KEY(game_id,team_id)
);
CREATE INDEX team_games_team ON team_games(team_id,game_id);
CREATE TABLE player_games (
  game_id text, player_id text REFERENCES players, team_id text NOT NULL,
  starter boolean, minutes smallint NOT NULL, plus_minus smallint,
  pts smallint NOT NULL, fgm smallint NOT NULL, fga smallint NOT NULL,
  tpm smallint NOT NULL, tpa smallint NOT NULL, ftm smallint NOT NULL, fta smallint NOT NULL,
  reb smallint NOT NULL, oreb smallint NOT NULL, dreb smallint NOT NULL, ast smallint NOT NULL,
  stl smallint NOT NULL, blk smallint NOT NULL, tov smallint NOT NULL, pf smallint NOT NULL,
  gis numeric(6,1) NOT NULL, gis_version text NOT NULL, game_score numeric(6,1) NOT NULL,
  PRIMARY KEY(game_id,player_id), FOREIGN KEY(game_id,team_id) REFERENCES team_games
);
CREATE INDEX player_games_player ON player_games(player_id,game_id);
GRANT SELECT ON teams,players,games,team_games,player_games TO swish_api;
GRANT SELECT,INSERT,UPDATE ON teams,players,games,team_games,player_games TO swish_collector;
COMMIT;
