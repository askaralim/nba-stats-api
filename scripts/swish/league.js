// Reuse the existing snapshot writers with the existing API account in a short-lived process.
const assert = require('node:assert/strict');
const db = require('../../config/db');
const seasons = require('../../services/leagueSeasonService');
const standings = require('../../services/standingsService');
const teams = require('../../services/teamService');
const leaders = require('../../services/espnScraperService');

async function refresh() {
  assert(!process.env.SWISH_SNAPSHOT_READS, 'The league writer needs the upstream read path');
  const season = await seasons.getCurrentSeasonRow();
  assert(season?.seasonYear && season.seasonType);
  const phases = [2];
  if (season.seasonType === 3) phases.push(3);
  const results = await Promise.allSettled([
    teams.getAllTeams().then(list => assert.equal(list.length, 30)),
    standings.getStandings({ season: season.seasonYear, seasonType: 2 }),
    ...phases.map(type => leaders.getPlayerStats({ season: season.seasonYear + '|' + type, limit: 100 }))
  ]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  const { rows } = await db.query(`SELECT
    EXISTS(SELECT FROM standings_snapshot_meta WHERE season_year=$1 AND season_type=2
      AND fetched_at > now() - interval '35 minutes') AS standings,
    (SELECT count(*)::int FROM player_leaders_snapshot_meta WHERE season_year=$1
      AND season_type=ANY($2::int[]) AND leaders_limit=100 AND effective_season_type_id=season_type
      AND fetched_at > now() - interval '35 minutes') AS leaders`, [season.seasonYear, phases]);
  assert(rows[0].standings && rows[0].leaders === phases.length, 'League snapshot is stale or has wrong phase');
  console.log('League snapshots ready', season.seasonYear, phases);
}

if (require.main === module) refresh().catch(err => {
  console.error('League refresh failed', err.code || err.name);
  process.exitCode = 1;
}).finally(() => db.closePool());
