// Independent worker. Use the collector account, never the API process or an HTTP trigger.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const { easternDay, read } = require('./sample');
const { closingPlays } = require('./closingPlays');
const { winProbability } = require('../../utils/transform/winProbability');
const snapshots = require('../../services/nbaSnapshots');
const teams = require('../../services/teamService');
const players = require('../../services/playerService');

const minute = 60000;
const hour = 60 * minute;
const day = 24 * hour;
const phase = e => e?.competitions?.[0]?.status?.type?.state;
const isoDay = d => new Date(d).toISOString().slice(0, 10);

function gameDays(now) {
  const today = Date.parse(easternDay(now));
  return [0,-1,1,-2,2,-3,3,4,5,6,7].map(n => isoDay(today + n * day));
}

function refreshAfter(events, now) {
  if (!events.length) return hour;
  if (events.every(e => phase(e) === 'post')) return 6 * hour;
  if (events.every(e => phase(e) === 'pre' && Date.parse(e.date) > now + 2 * hour)) return hour;
  return events.some(e => phase(e) === 'in') ? 0 : minute;
}

// Keep just the fields consumed by the existing game and team transformers.
function fixture({ id, date, shortName, competitions }) {
  const { status, competitors } = competitions[0];
  const sides = competitors.map(({ homeAway, score, record, records, leaders, linescores, team }) => ({
    homeAway, score: score?.displayValue ?? score?.value ?? score, record, records, leaders, linescores,
    team: { id: team.id, abbreviation: team.abbreviation, displayName: team.displayName,
      name: team.name, location: team.location, logo: team.logo }
  }));
  return { id, date, shortName, competitions: [{ status, competitors: sides }] };
}

function summaryFields(id, data) {
  const { header, boxscore, injuries, seasonseries } = data;
  assert.equal(String(header?.id), String(id));
  assert.equal(header.competitions[0].competitors.length, 2);
  const result = { header, boxscore, injuries, seasonseries };
  const trend = winProbability(data);
  if (trend) result.winProbability = trend;
  if (phase(header) === 'post') {
    assert.equal(boxscore?.teams?.length, 2);
    assert.equal(boxscore?.players?.length, 2);
    const closing = closingPlays(data);
    if (closing.length) result.closingPlays = closing;
  }
  return result;
}

async function sync(client, mode, limit = Infinity) {
  const kinds = { games: ['board','game'], history: ['board','game'],
    teams: ['team','roster','statistics','schedule'], players: ['info','stats','bio','advanced'] };
  assert(Object.hasOwn(kinds, mode));
  const { rows } = await client.query(
    'SELECT kind,entity_id,fetched_at FROM swish_v1.nba_snapshots WHERE kind=ANY($1::text[])', [kinds[mode]]);
  const stamp = new Map(rows.map(r => [r.kind + ':' + r.entity_id, +r.fetched_at]));
  const unavailable = new Set();
  if (mode === 'players') {
    const placeholders = await client.query(
      "SELECT kind,entity_id FROM swish_v1.nba_snapshots WHERE kind=ANY($1::text[]) AND payload ? 'unavailable'", [kinds[mode]]);
    for (const r of placeholders.rows) unavailable.add(r.kind + ':' + r.entity_id);
  }
  let writes = Promise.resolve();
  let written = 0, failed = 0, attempts = 0;
  const missing = (kind, id, ttl) => !stamp.has(kind + ':' + id) ||
    Date.now() - stamp.get(kind + ':' + id) >= ttl;

  async function collect(kind, id, load) {
    if (attempts >= limit) return;
    attempts++;
    const started = new Date();
    try {
      const value = await load();
      assert(value && Object.keys(value).length, 'Empty payload');
      // The upstream fetches can overlap. A pg Client must issue one query at a time.
      const write = writes.then(() => snapshots.write(client, kind, id, value, started));
      writes = write.catch(() => {});
      await write;
      written++;
      return value;
    } catch (err) {
      failed++;
      console.error(kind, id, err.status || err.code || err.name);
      if (err.status === 429 || err.code?.startsWith('42') || failed >= 12) throw err;
    }
  }

  async function batch(items, run) {
    for (let i = 0; i < items.length && attempts < limit; i += 4) {
      const before = attempts;
      const result = await Promise.allSettled(items.slice(i, i+4).map(run));
      const error = result.find(r => r.status === 'rejected');
      if (error) throw error.reason;
      if (before !== attempts) await delay(450);
    }
  }

  async function games(date, history) {
    const key = date.replaceAll('-', '');
    const previous = (await client.query(
      "SELECT payload FROM swish_v1.nba_snapshots WHERE kind='board' AND entity_id=$1", [key])).rows[0]?.payload;
    let board = previous;
    if (!board || (!history && missing('board', key, refreshAfter(board.events, Date.now())))) {
      board = await collect('board', key, async () => {
        const data = await read('/scoreboard?dates=' + key);
        assert(Array.isArray(data.events));
        for (const e of data.events) {
          assert(e.id && phase(e) && e.competitions[0].competitors.length === 2);
        }
        for (const e of previous?.events || []) {
          if (phase(e) === 'post') assert(data.events.some(n => n.id === e.id && phase(n) === 'post'));
        }
        assert(!previous?.events.length || data.events.length);
        return { day: { date }, events: data.events.map(fixture) };
      }) || previous;
    }
    if (!board) return;
    const states = history ? [] : (await client.query(
      `SELECT entity_id, payload#>>'{header,competitions,0,status,type,state}' AS state
       FROM swish_v1.nba_snapshots WHERE kind='game' AND entity_id=ANY($1::text[])`,
      [board.events.map(e => e.id)])).rows;
    const current = new Map(states.map(row => [row.entity_id, row.state]));
    await batch(board.events, async e => {
      const age = history ? Infinity : refreshAfter([e], Date.now());
      const changed = !history && phase(e) !== current.get(e.id);
      if (current.get(e.id) === 'post' && phase(e) !== 'post') return;
      if (!changed && !missing('game', e.id, age)) return;
      await collect('game', e.id, async () => {
        const summary = summaryFields(e.id, await read('/summary?region=us&lang=en&contentorigin=espn&event=' + e.id));
        if (phase(e) === 'post') assert.equal(phase(summary.header), 'post');
        if (phase(e) === 'in') assert.notEqual(phase(summary.header), 'pre');
        return summary;
      });
    });
  }

  if (mode === 'games' || mode === 'history') {
    const dates = mode === 'games' ? gameDays(Date.now()) : (await client.query(
      'SELECT DISTINCT day_et::text AS d FROM public.games ORDER BY d DESC')).rows.map(r => r.d);
    for (const date of dates) {
      if (attempts >= limit) break;
      await games(date, mode === 'history');
    }
  } else if (mode === 'teams') {
    const tasks = [];
    const scheduleTypes = [2];
    const season = await client.query('SELECT season_type FROM swish_v1.league_seasons WHERE is_current');
    if ([3, 5].includes(season.rows[0]?.season_type)) scheduleTypes.push(3);
    for (const id of teams.allTeamAbbreviations) {
      tasks.push(['team', id, hour, async () => {
        const { team } = await read('/teams/' + id + '?region=us&lang=en');
        assert(team?.id && snapshots.teamId(team.abbreviation) === id);
        return team;
      }], ['roster', id, hour, async () => {
        const roster = await teams.getTeamRoster(id);
        assert(roster.roster.length && roster.roster.every(p => p.id));
        return roster;
      }], ['statistics', id, 30 * minute, async () => {
        const data = await teams.getTeamStatistics(id);
        assert(data.teamTotals?.length && data.results?.length);
        return { team: { recordSummary: data.team?.recordSummary }, teamTotals: data.teamTotals,
          results: data.results.map(category => ({ leaders: (category.leaders || []).map(({ athlete, statistics }) => ({
            athlete: athlete && { id: athlete.id, displayName: athlete.displayName, fullName: athlete.fullName,
              shortName: athlete.shortName, position: athlete.position, jersey: athlete.jersey, headshot: athlete.headshot },
            statistics: (statistics || []).map(group => ({ stats: (group.stats || []).map(
              ({ name, displayValue, value }) => ({ name, displayValue, value })) }))
          })) })) };
      }]);
      for (const type of scheduleTypes) {
        tasks.push(['schedule', id + ':' + type, 15 * minute, async () => {
          const data = await teams.getTeamScheduleRaw(id, type);
          assert(Array.isArray(data.events) && (type !== 2 || data.events.length));
          return { events: data.events.map(fixture) };
        }]);
      }
    }
    await batch(tasks.filter(([k,id,ttl]) => missing(k,id,ttl)), ([k,id,,load]) => collect(k,id,load));
  } else if (mode === 'players') {
    const ids = await client.query(`SELECT player_id, max(last_game) AS last_game FROM (
      SELECT player_id, max(synced_at) AS last_game, max(gis) AS best
      FROM public.player_games JOIN public.games USING (game_id) GROUP BY player_id
      UNION ALL SELECT p->>'id', NULL, NULL FROM swish_v1.nba_snapshots,
        jsonb_array_elements(payload->'roster') p WHERE kind='roster'
    ) t WHERE player_id ~ '^[0-9]+$' GROUP BY player_id
    ORDER BY max(last_game) DESC NULLS LAST, max(best) DESC NULLS LAST, player_id`);
    const tasks = [];
    for (const { player_id: id, last_game: lastGame } of ids.rows) {
      for (const [kind, ttl, suffix] of [
        ['info',day,''], ['stats',6*hour,'/stats'],
        ['bio',day,'/bio'], ['advanced',day,'/stats']
      ]) {
        const newFinal = ['stats','advanced'].includes(kind) && lastGame && +lastGame > stamp.get(kind + ':' + id);
        if (newFinal || missing(kind, id, ttl)) tasks.push([kind,id,suffix]);
      }
    }
    await batch(tasks, ([kind,id,suffix]) => collect(kind,id,async () => {
      const url = players.baseUrl + '/' + id + suffix + '?region=us&lang=en&contentorigin=espn' +
        (kind === 'advanced' ? '&advanced=true' : '');
      const noPrevious = !stamp.has(kind + ':' + id) || unavailable.has(kind + ':' + id);
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.status === 404 && kind !== 'info' && noPrevious) {
        // Some rookies have a roster spot but no statistics yet.
        return { unavailable: true };
      }
      if (!res.ok) throw Object.assign(new Error('Player feed'), { status: res.status });
      const data = await res.json();
      if (kind === 'info') assert.equal(String(data.athlete?.id), id);
      assert(!data.error && !data.errors);
      if (kind !== 'info' && !Object.keys(data).length && noPrevious) {
        return { unavailable: true };
      }
      return players.translateResponse(data);
    }));
  } else throw new Error('Unknown sync mode');
  console.log(JSON.stringify({ mode, attempts, written, failed }));
  return failed;
}

async function main() {
  const mode = process.argv[2];
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 6000 });
  await client.connect();
  try {
    const check = await client.query(`SELECT current_database()='swish' AND current_user='swish_collector' AS ok,
      pg_try_advisory_lock(hashtext('swish-sync:' || $1)) AS locked`, [mode]);
    assert(check.rows[0].ok);
    if (!check.rows[0].locked) return;
    const failures = await sync(client, mode, Number(process.argv[3]) || Infinity);
    if (failures) process.exitCode = 1;
  } finally {
    await client.end();
    await require('../../config/db').getPool()?.end();
  }
}

if (require.main === module) main().catch(err => {
  console.error('Snapshot sync failed', err.code || err.status || err.name);
  process.exitCode = 1;
});
module.exports = { sync, gameDays, refreshAfter, summaryFields, fixture };
