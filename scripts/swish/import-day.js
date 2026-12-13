// One fixed ET day. Apply schema.sql separately with the admin account.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { collect } = require('./sample');

const keys = {
  teams: ['espn_team_id'], players: ['player_id'], games: ['game_id'],
  team_games: ['game_id','team_id'], player_games: ['game_id','player_id']
};

async function save(db, batch) {
  await db.query('BEGIN');
  try {
    for (const [table, pk] of Object.entries(keys)) {
      const rows = batch.flatMap(game => game[table]);
      // Column names come exclusively from the fixed row shapes in sample.js.
      const cols = Object.keys(rows[0]);
      const updates = cols.filter(c => !pk.includes(c)).map(c => c+'=excluded.'+c);
      if (table === 'games') updates.push('synced_at=now()');
      await db.query(`INSERT INTO ${table} (${cols})
        SELECT ${cols} FROM jsonb_populate_recordset(null::${table}, $1::jsonb)
        ON CONFLICT (${pk}) DO UPDATE SET ${updates}`, [JSON.stringify(rows)]);
    }
    const { rows } = await db.query(`SELECT game_id,count(*)::int AS n FROM player_games
      WHERE game_id=ANY($1) GROUP BY game_id`, [batch.map(g => g.games[0].game_id)]);
    for (const game of batch) {
      assert.equal(rows.find(r => r.game_id === game.games[0].game_id)?.n, game.player_games.length);
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 6000 });
  const batch = await collect();
  await db.connect();
  try {
    const check = await db.query("SELECT current_user='swish_collector' AND current_database()='swish' AS ok");
    assert(check.rows[0].ok);
    await save(db, batch);
    if (process.argv.includes('--verify-replay')) {
      // Compare the whole pilot database, excluding the intended sync timestamp.
      const snapshot = async () => {
        const result = {};
        for (const [table, pk] of Object.entries(keys)) {
          const { rows } = await db.query(`SELECT to_jsonb(t) - 'synced_at' AS data FROM ${table} t ORDER BY ${pk}`);
          result[table] = rows;
        }
        return result;
      };
      const before = await snapshot();
      await save(db, batch);
      assert.deepEqual(await snapshot(), before);
      console.log('Replay identical across five tables');
    }
    console.log('Committed', batch.length, 'games,', batch.flatMap(g => g.player_games).length, 'player lines');
  } finally {
    await db.end();
  }
}

module.exports = { save };

if (require.main === module) main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
