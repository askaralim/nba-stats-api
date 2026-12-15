const db = require('../config/db');
const logger = require('../utils/logger');

// Serialize only overlapping game/player IDs, including batches in a different order.
// A failed read must not turn into another paid request.
async function loadOrGenerate(keys, model, generate) {
  const saved = new Map();
  let client;
  try {
    client = await db.getClient();
    if (!client) return saved;
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT content_key, body, saved_at FROM swish_v1.ai_editorial WHERE content_key = ANY($1::text[])', [keys]);
    for (const row of rows) saved.set(row.content_key, row);
    const absent = [...new Set(keys)].filter(key => !saved.has(key)).sort();
    if (absent.length) {
      const locks = await client.query(
        'SELECT k FROM unnest($1::text[]) k WHERE pg_try_advisory_xact_lock(hashtextextended(k, 0))', [absent]);
      const owned = locks.rows.map(r => r.k);
      // A different process may have committed between the initial read and lock.
      const fresh = await client.query(
        'SELECT content_key, body, saved_at FROM swish_v1.ai_editorial WHERE content_key = ANY($1::text[])', [absent]);
      for (const row of fresh.rows) saved.set(row.content_key, row);
      const missing = owned.filter(k => !saved.has(k));
      if (missing.length) {
        const entries = await generate(missing, client);
        if (entries.length) {
          const inserted = await client.query(
            `INSERT INTO swish_v1.ai_editorial (content_key, body, model)
             SELECT k, b, $3 FROM unnest($1::text[], $2::text[]) AS items(k,b)
             ON CONFLICT (content_key) DO NOTHING RETURNING content_key, body, saved_at`,
            [entries.map(e => e.key), entries.map(e => e.body), model]);
          await client.query('COMMIT');
          for (const row of inserted.rows) saved.set(row.content_key, row);
          return saved;
        }
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    logger.warn({ component: 'editorialStore', code: err.code }, 'Editorial storage unavailable');
  } finally {
    client?.release();
  }
  return saved;
}

module.exports = { loadOrGenerate };
