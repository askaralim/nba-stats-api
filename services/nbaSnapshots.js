const db = require('../config/db');
const { AppError } = require('../middleware/errorHandler');

function enabled(group) {
  return (process.env.SWISH_SNAPSHOT_READS || '').split(',').includes(group);
}

// Absence and an explicitly empty match day mean different things. Never
// turn a collector failure into a request-time fetch or an empty leaderboard.
async function read(kind, id) {
  const { rows } = await db.query(
    'SELECT payload FROM swish_v1.nba_snapshots WHERE kind=$1 AND entity_id=$2',
    [kind, String(id).toLowerCase()]);
  if (!rows.length) throw pending();
  return rows[0].payload;
}

async function write(client, kind, id, data, started) {
  await client.query(
    `INSERT INTO swish_v1.nba_snapshots AS old (kind, entity_id, payload, fetched_at)
     VALUES ($1,$2,$3::jsonb,$4)
     ON CONFLICT (kind,entity_id) DO UPDATE SET
       payload=excluded.payload, fetched_at=excluded.fetched_at
     WHERE old.fetched_at <= excluded.fetched_at`,
    [kind, String(id).toLowerCase(), JSON.stringify(data), started]);
}

// ESPN uses WAS as the team URL and WSH in roster/scoreboard responses.
function teamId(abbreviation) {
  const id = abbreviation.toLowerCase();
  return id === 'wsh' ? 'was' : id;
}

function pending() {
  return new AppError('Data pending synchronization', 503, 'SNAPSHOT_PENDING');
}

function dayKey(date) {
  if (typeof date === 'string') return date.replaceAll('-', '');
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' })
    .format(date ?? Date.now()).replaceAll('-', '');
}

async function game(id) {
  try {
    return await read('game', id);
  } catch (error) {
    if (error.code !== 'SNAPSHOT_PENDING') throw error;
    // Far-future schedule links are available before detailed previews exist.
    const { rows } = await db.query(
      `SELECT event FROM swish_v1.nba_snapshots s,
        jsonb_array_elements(s.payload->'events') event
       WHERE s.kind='schedule' AND event->>'id'=$1
         AND event#>>'{competitions,0,status,type,state}'='pre'
       ORDER BY s.fetched_at DESC LIMIT 1`, [String(id)]);
    if (!rows.length) throw error;
    return { header: rows[0].event };
  }
}

module.exports = { enabled, read, write, teamId, pending, dayKey, game };
