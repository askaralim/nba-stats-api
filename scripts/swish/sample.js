const assert = require('node:assert/strict');
const { calculateGIS } = require('../../utils/transform/playerScoring');
const { analyze } = require('./highlights');

const day = '20261212';
const ids = Array.from({ length: 8 }, (_, i) => String(401910090 + i));
const base = 'https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba';

function number(value) {
  assert.match(String(value), /^[+-]?\d+$/);
  return Number(value);
}

function stats(s, team) {
  const [fgm, fga] = s['fieldGoalsMade-fieldGoalsAttempted'].split('-').map(number);
  const [tpm, tpa] = s['threePointFieldGoalsMade-threePointFieldGoalsAttempted'].split('-').map(number);
  const [ftm, fta] = s['freeThrowsMade-freeThrowsAttempted'].split('-').map(number);
  assert(fgm <= fga && tpm <= tpa && ftm <= fta && tpm <= fgm);
  return {
    pts: number(s.points), fgm, fga, tpm, tpa, ftm, fta,
    reb: number(team ? s.totalRebounds : s.rebounds),
    oreb: number(s.offensiveRebounds), dreb: number(s.defensiveRebounds),
    ast: number(s.assists), stl: number(s.steals), blk: number(s.blocks),
    tov: number(team ? s.totalTurnovers : s.turnovers), pf: number(s.fouls)
  };
}

function gameScore(p) {
  return (10*p.pts + 4*p.fgm - 7*p.fga - 4*(p.fta-p.ftm) + 7*p.oreb +
    3*p.dreb + 10*p.stl + 7*p.ast + 7*p.blk - 4*p.pf - 10*p.tov) / 10;
}

function easternDay(date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(new Date(date));
}

function didNotPlay(a, keys) {
  // ESPN sometimes sets didNotPlay=false for inactive placeholders.
  return a.didNotPlay || (a.active === false && !a.starter &&
    a.stats[keys.indexOf('minutes')] === '--' && a.stats.every(v => ['--','0','0-0'].includes(v)));
}

function transform(event, summary) {
  const game_id = event.id;
  const { header, boxscore } = summary;
  assert.equal(header.id, game_id);
  assert(Number.isInteger(event.season?.year) && [2, 3, 5].includes(event.season.type));
  assert.equal(header.season.year, event.season.year);
  assert.equal(header.season.type, event.season.type);
  const match = header.competitions[0];
  assert.equal(match.status.type.name, 'STATUS_FINAL');
  const teams = [], players = [], team_games = [], player_games = [];
  const sides = ['away', 'home'].map(side => match.competitors.find(c => c.homeAway === side));
  const periods = sides[0].linescores.map((_, i) => sides.map(c => number(c.linescores[i].displayValue)));
  const scores = sides.map(c => number(c.score));
  assert(scores[0] !== scores[1] && periods.length >= 4);
  for (const [index, c] of sides.entries()) {
    const team_id = c.team.id;
    const board = event.competitions[0].competitors.find(b => b.team.id === team_id);
    assert.equal(number(board.score), scores[index]);
    assert.equal(periods.reduce((sum, pair) => sum + pair[index], 0), scores[index]);
    teams.push({ espn_team_id: team_id, abbreviation: c.team.abbreviation,
      name: c.team.displayName, logo_url: c.team.logos?.[0]?.href ?? null });
    const team = boxscore.teams.find(t => t.team.id === team_id);
    const s = Object.fromEntries(team.statistics.map(x => [x.name, x.displayValue]));
    const line = { game_id, team_id, ...stats({ ...s, points: c.score }, true),
      points_conceded_off_turnovers: number(s.turnoverPoints), paint: number(s.pointsInPaint),
      fast_break: number(s.fastBreakPoints), largest_lead: number(s.largestLead) };
    team_games.push(line);
    const group = boxscore.players.find(t => t.team.id === team_id).statistics[0];
    const rows = [];
    for (const a of group.athletes) {
      if (didNotPlay(a, group.keys)) continue;
      assert.equal(a.stats.length, group.keys.length);
      const player_id = a.athlete.id;
      assert(player_id && !players.some(p => p.player_id === player_id));
      players.push({ player_id, name: a.athlete.displayName,
        position: a.athlete.position?.abbreviation ?? null, headshot: a.athlete.headshot?.href ?? null });
      const raw = Object.fromEntries(group.keys.map((k, i) => [k, a.stats[i]]));
      const p = stats(raw, false);
      assert.equal(2*p.fgm + p.tpm + p.ftm, p.pts);
      const gis = calculateGIS({ stats: { ...raw, fieldGoals: p.fgm+'-'+p.fga,
        threePointers: p.tpm+'-'+p.tpa, freeThrows: p.ftm+'-'+p.fta } }, scores[index] > scores[1-index]);
      rows.push({ game_id, team_id, player_id, ...p, starter: a.starter, minutes: number(raw.minutes),
        plus_minus: number(raw.plusMinus), gis, gis_version: 'v1', game_score: gameScore(p) });
    }
    for (const k of ['pts','fgm','fga','tpm','tpa','ftm','fta']) {
      assert.equal(rows.reduce((sum,p) => sum+p[k], 0), line[k], game_id+' '+k);
    }
    player_games.push(...rows);
  }
  const playerTeams = new Map(player_games.map(p => [p.player_id, p.team_id]));
  const game = { game_id, season_end_year: header.season.year, phase: header.season.type,
    day_et: easternDay(match.date), start_at: match.date, status: match.status.type.name,
    away_id: sides[0].team.id, home_id: sides[1].team.id, away_score: scores[0], home_score: scores[1],
    periods, ...analyze(summary.plays, sides.map(c => c.team.id), periods, playerTeams) };
  return { teams, players, games: [game], team_games, player_games };
}

async function read(path) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw Object.assign(new Error(path + ' HTTP ' + res.status), { status: res.status });
  return res.json();
}

async function collect() {
  const board = await read('/scoreboard?dates=' + day);
  const batch = [];
  for (const id of ids) {
    const event = board.events.find(e => e.id === id);
    assert(event, 'Missing game ' + id);
    const summary = await read('/summary?region=us&lang=en&contentorigin=espn&event=' + id);
    batch.push(transform(event, summary));
  }
  return batch;
}

module.exports = { transform, collect, gameScore, ids, easternDay, read, didNotPlay };
