// Run after the NBA slate, independently of app traffic. All dates are Eastern.
const db = require('../../config/db');
const editorial = require('../../services/swishEditorial');
const finals = require('../../services/swishFinals');

async function run(task, day) {
  if (!['games', 'players'].includes(task) || process.env.SWISH_RDS_FINALS !== 'true' || !db.isConfigured) {
    throw new Error('Expected games or players with RDS finals enabled');
  }
  const { rows } = await db.query(
    `SELECT game_id FROM public.games
     WHERE day_et = $1 AND status = 'STATUS_FINAL' ORDER BY start_at, game_id`, [day]);
  const ids = rows.map(r => r.game_id);
  if (!ids.length) return [];
  const missing = [];
  if (task === 'games') {
    for (const id of ids) {
      try {
        const game = await editorial.collectedGame(id);
        if (!game || (await editorial.savedSummary(id, game)).source !== 'ai') missing.push(id);
      } catch {
        missing.push(id);
      }
    }
  } else {
    const leaders = (await finals.performers(ids)).slice(0, 10);
    if (!leaders.length) return ids;
    await editorial.briefs(leaders);
    // Statistical fallbacks are display-only. Count only committed model outputs.
    const keys = leaders.map(p => 'brief:' + p.competitionId + ':' + p.id);
    const saved = await db.query(
      'SELECT content_key FROM swish_v1.ai_editorial WHERE content_key = ANY($1::text[])', [keys]);
    for (const key of keys) if (!saved.rows.some(r => r.content_key === key)) missing.push(key);
  }
  return missing;
}

if (require.main === module) {
  const task = process.argv[2];
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(Date.now() - 86400000);
  run(task, day).then(missing => {
    console.log(JSON.stringify({ task, day, missing }));
    if (missing.length) process.exitCode = 1;
  }).catch(error => {
    console.error(task, day, error.code || error.name);
    process.exitCode = 1;
  }).finally(() => db.closePool());
}

module.exports = { run };
