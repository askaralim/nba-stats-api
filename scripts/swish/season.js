// Final games only. Dates are ESPN (US Eastern) competition days.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { read, transform, easternDay } = require('./sample');
const { save } = require('./import-day');

function dates(from, to) {
  assert(/^\d{4}-\d\d-\d\d$/.test(from) && /^\d{4}-\d\d-\d\d$/.test(to));
  assert(from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86400000);
  const days = [];
  for (let d = Date.parse(from); d <= Date.parse(to); d += 86400000) {
    days.push(new Date(d).toISOString().slice(0, 10));
  }
  assert(days[0] === from && days.at(-1) === to);
  return days;
}

function eligible(e) {
  return Number.isInteger(e.season?.year) && [2, 3, 5].includes(e.season.type) &&
    e.status?.type?.name === 'STATUS_FINAL';
}

async function sync(db, days, refreshDay) {
  const seen = new Set();
  let written = 0, errors = 0;
  const existing = await db.query(`SELECT game_id FROM games WHERE day_et BETWEEN $2 AND $3
    AND ($1::date IS NULL OR (synced_at AT TIME ZONE 'America/New_York')::date >= $1)`, [refreshDay, days[0], days.at(-1)]);
  const stored = new Set(existing.rows.map(r => r.game_id));
  for (const day of days) {
    let events;
    try {
      const board = await read('/scoreboard?dates=' + day.replaceAll('-', ''));
      events = board.events.filter(eligible);
    } catch (err) {
      if (err.status === 429) throw err;
      console.error(day, err.message);
      errors++;
      continue;
    }
    for (const event of events) {
      const id = event.id;
      if (seen.has(id)) continue;
      seen.add(id);
      if (stored.has(id)) continue;
      try {
        const summary = await read('/summary?region=us&lang=en&contentorigin=espn&event=' + id);
        const game = transform(event, summary);
        assert.equal(game.games[0].day_et, day);
        await save(db, [game]);
        written++;
      } catch (err) {
        if (err.status === 429) throw err;
        errors++;
        console.error(day, id, err.message.slice(0, 160));
      }
    }
    console.log(day, events.length, 'finals', events.map(e => e.id).join(','));
  }
  console.log({ expected: seen.size, written, errors });
  if (errors) process.exitCode = 1;
}

async function main() {
  const today = easternDay(Date.now());
  const [from, to = today] = process.argv.slice(2);
  // Recheck corrections once per Eastern day. Explicit backfills fill gaps only.
  const days = dates(from || new Date(Date.parse(today) - 3*86400000).toISOString().slice(0,10), to);
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 6000 });
  await db.connect();
  try {
    const check = await db.query("SELECT current_user='swish_collector' AND current_database()='swish' AS ok");
    assert(check.rows[0].ok);
    const lock = await db.query('SELECT pg_try_advisory_lock(20261212) AS ok');
    assert(lock.rows[0].ok, 'A sync is already running');
    await sync(db, days, from ? null : today);
  } finally {
    await db.end();
  }
}

if (require.main === module) main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});

module.exports = { dates, eligible };
