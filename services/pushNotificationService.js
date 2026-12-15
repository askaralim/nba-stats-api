/**
 * Expo push: register device tokens and send scheduled alerts
 * (close games in last ~5 min of Q4/OT, MVP GIS when a game ends).
 *
 * Storage:
 * - When PostgreSQL is configured (DATABASE_URL / PG*), tokens are stored in `push_tokens`
 *   (see migrations/003_create_push_tokens.sql). All instances share the same list; survives deploys.
 * - Without DB, tokens are kept in an in-memory Set only (lost on restart; not shared across instances).
 *
 * Env:
 * - DISABLE_PUSH_CRON=true — skip scheduled push checks (use until APNs/Expo push is validated).
 * - PUSH_MVP_MIN_GIS — minimum GIS to send “本场最佳” (default 30).
 * - PUSH_CLOSE_GAME_MAX_MARGIN — max |away−home| to treat as “胶着” for close-game pushes (default 4 = only if margin < 5).
 */

const db = require('../config/db');
const nbaService = require('./nbaService');
const gameTransformer = require('../utils/gameTransformer');
const { formatPlayerNameForDisplay } = require('../utils/playerName');
const { getTeamNameZhCn } = require('../utils/teamTranslations');
const logger = require('../utils/logger');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const MAX_MEMORY_TOKENS = 10000;

/** In-memory fallback when DB is off @type {Set<string>} */
const memoryTokens = new Set();
/** @type {Set<string>} */
const closeGameAlerted = new Set();
/** @type {Set<string>} */
const mvpNotified = new Set();
// Only notify on a live-to-final transition observed by this process.
const liveGames = new Map();

/**
 * @param {string} token
 * @param {string} platform
 */
async function registerToken(token, platform) {
  const t = (token || '').trim();
  if (t.length < 10) return;

  if (db.isConfigured) {
    try {
      await db.query(
        `INSERT INTO push_tokens (token, platform, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (token) DO UPDATE SET
           platform = COALESCE(EXCLUDED.platform, push_tokens.platform),
           updated_at = NOW()`,
        [t, platform || null]
      );
      return;
    } catch (e) {
      logger.error({ component: 'push', code: e.code }, 'DB register failed');
      throw e;
    }
  }

  if (memoryTokens.size >= MAX_MEMORY_TOKENS && !memoryTokens.has(t)) {
    const first = memoryTokens.values().next().value;
    memoryTokens.delete(first);
  }
  memoryTokens.add(t);
}

async function unregisterToken(token) {
  const t = token.trim();
  if (db.isConfigured) await db.query('DELETE FROM push_tokens WHERE token = $1', [t]);
  memoryTokens.delete(t);
}

async function getRecipientTokens() {
  if (db.isConfigured) {
    try {
      const { rows } = await db.query('SELECT token FROM push_tokens');
      return rows.map((r) => r.token).filter(Boolean);
    } catch (e) {
      logger.error({ component: 'push', errorMessage: e.message }, 'Failed to load tokens from DB');
      return Array.from(memoryTokens);
    }
  }
  return Array.from(memoryTokens);
}

/**
 * @returns {Promise<number>}
 */
async function getTokenCount() {
  if (db.isConfigured) {
    try {
      const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM push_tokens');
      return rows[0]?.n ?? 0;
    } catch {
      return memoryTokens.size;
    }
  }
  return memoryTokens.size;
}

function parseClockToSeconds(clock) {
  if (!clock || typeof clock !== 'string') return null;
  const t = clock.trim();
  if (/^end$/i.test(t)) return 0;
  const parts = t.split(':');
  if (parts.length === 2) {
    const m = parseInt(parts[0], 10);
    const s = parseInt(parts[1], 10);
    if (!Number.isNaN(m) && !Number.isNaN(s)) return m * 60 + s;
  }
  return null;
}

const PUSH_CHUNK = 80;

/** Short label for push copy: Chinese city+name, else English city+name, else tricode */
function teamDisplayLabel(team) {
  if (!team) return '';
  const zh = [team.cityZhCN, team.nameZhCN].filter(Boolean).join('');
  if (zh) return zh;
  const en = [team.city, team.name].filter(Boolean).join(' ').trim();
  if (en) return en;
  return team.abbreviation || '';
}

async function sendExpoPush(messages) {
  if (!messages.length) return;
  for (let i = 0; i < messages.length; i += PUSH_CHUNK) {
    const chunk = messages.slice(i, i + PUSH_CHUNK);
    const body = JSON.stringify(chunk.length === 1 ? chunk[0] : chunk);
    const res = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn({ component: 'push', statusCode: res.status, body: text.slice(0, 200) }, 'Expo send failed');
    }
  }
}

async function broadcastToAll(title, body, data) {
  const recipients = await getRecipientTokens();
  if (!recipients.length) return;
  const messages = recipients.map((to) => ({
    to,
    sound: 'default',
    title,
    body,
    data: data || {},
  }));
  return sendExpoPush(messages);
}

async function getTopGisPlayerForGame(gameId) {
  try {
    const { summaryData } = await nbaService.getGameDetails(gameId);
    // The final scoreboard can arrive before the final boxscore.
    if (!summaryData?.boxscore || summaryData.header?.competitions?.[0]?.status?.type?.state !== 'post') return null;
    const boxscore = gameTransformer.transformBoxscore(summaryData.boxscore, true);
    if (!boxscore?.teams) return null;

    let best = null;
    for (const team of boxscore.teams) {
      const starters = team.starters || [];
      const bench = team.bench || [];
      const teamPlayers = [...starters, ...bench].filter((p) => !p.didNotPlay);
      for (const player of teamPlayers) {
        if (player.gis == null) continue;
        const gis = Number(player.gis);
        if (!best || gis > best.gis) {
          const pts = Number(player.stats?.points) || 0;
          const reb = Number(player.stats?.rebounds) || 0;
          const ast = Number(player.stats?.assists) || 0;
          best = {
            gis,
            playerId: player.athleteId ? String(player.athleteId) : null,
            name: formatPlayerNameForDisplay(player.name || player.shortName || ''),
            teamAbbreviation: team.abbreviation || '',
            teamNameZhCN: getTeamNameZhCn(team.name),
            points: pts,
            rebounds: reb,
            assists: ast,
          };
        }
      }
    }
    return best;
  } catch (e) {
    logger.warn({ component: 'push', task: 'getTopGisForGame', gameId, errorMessage: e.message }, 'getTopGisForGame failed');
    return null;
  }
}

async function runScheduledChecks() {
  if (process.env.DISABLE_PUSH_CRON === 'true') return;

  const recipientCount = await getTokenCount();
  if (recipientCount === 0) return;

  // ESPN groups the evening slate by US date, including games ending after midnight.
  const dateKey = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' })
    .format(new Date()).replace(/-/g, '');
  for (const [id, seen] of liveGames) {
    if (Date.now() - seen > 15 * 60000) liveGames.delete(id);
  }

  let scoreboardData;
  try {
    scoreboardData = await nbaService.getScoreboard(dateKey);
  } catch (e) {
    logger.warn({ component: 'push', task: 'scoreboard', errorMessage: e.message }, 'Scoreboard fetch failed');
    return;
  }

  // Full games (not minimized): need gameClock + scores for close-game logic.
  const transformed = gameTransformer.transformScoreboard(scoreboardData, false);
  const games = transformed.games || [];

  const closeGameMaxMargin =
    Number.isFinite(Number(process.env.PUSH_CLOSE_GAME_MAX_MARGIN)) &&
    Number(process.env.PUSH_CLOSE_GAME_MAX_MARGIN) >= 0
      ? Number(process.env.PUSH_CLOSE_GAME_MAX_MARGIN)
      : 4;

  for (const game of games) {
    const gameId = game.gameId;
    if (!gameId) continue;

    const away = game.awayTeam?.abbreviation || '';
    const home = game.homeTeam?.abbreviation || '';

    if (game.gameStatus === 2) liveGames.set(gameId, Date.now());
    if (game.gameStatus === 2 && game.period >= 4) {
      const sec = parseClockToSeconds(game.gameClock);
      const awayScore = game.awayTeam?.score;
      const homeScore = game.homeTeam?.score;
      const a =
        awayScore !== undefined && awayScore !== null && awayScore !== ''
          ? Number(awayScore)
          : NaN;
      const h =
        homeScore !== undefined && homeScore !== null && homeScore !== ''
          ? Number(homeScore)
          : NaN;

      if (
        sec !== null &&
        sec <= 300 &&
        Number.isFinite(a) &&
        Number.isFinite(h) &&
        Math.abs(a - h) <= closeGameMaxMargin
      ) {
        const key = `${dateKey}_${gameId}_close`;
        if (!closeGameAlerted.has(key)) {
          closeGameAlerted.add(key);
          const margin = Math.abs(a - h);
          const body = `${away} ${a} @ ${home} ${h}，分差${margin}分，末节剩余不足5分钟。点击查看`;
          await broadcastToAll('末节关键时刻', body, {
            type: 'close_game',
            gameId: String(gameId),
            awayScore: a,
            homeScore: h,
            margin,
          });
          logger.info({ component: 'push', alert: 'closeGame', gameId, away, awayScore: a, home, homeScore: h, margin }, 'Close-game alert sent');
        }
      }
    }

    if (game.gameStatus === 3 && liveGames.has(gameId)) {
      const key = `${dateKey}_${gameId}_mvp`;
      if (!mvpNotified.has(key)) {
        const top = await getTopGisPlayerForGame(gameId);
        const minGis = Number(process.env.PUSH_MVP_MIN_GIS) || 30;
        if (top && top.gis >= minGis) {
          mvpNotified.add(key);
          liveGames.delete(gameId);
          const awayTeam = game.awayTeam;
          const homeTeam = game.homeTeam;
          const awayLabel = teamDisplayLabel(awayTeam) || awayTeam?.abbreviation || '客场';
          const homeLabel = teamDisplayLabel(homeTeam) || homeTeam?.abbreviation || '主场';
          const as =
            awayTeam?.score !== undefined && awayTeam?.score !== null && awayTeam?.score !== ''
              ? Number(awayTeam.score)
              : NaN;
          const hs =
            homeTeam?.score !== undefined && homeTeam?.score !== null && homeTeam?.score !== ''
              ? Number(homeTeam.score)
              : NaN;
          const scoreLine =
            Number.isFinite(as) && Number.isFinite(hs)
              ? `${awayLabel} ${as} - ${homeLabel} ${hs}`
              : `${awayTeam?.abbreviation || ''} @ ${homeTeam?.abbreviation || ''}`;
          const statBits = [`${top.points}分`, `${top.rebounds}板`, `${top.assists}助`];
          const statLine = statBits.join('');
          const teamTag = top.teamNameZhCN || top.teamAbbreviation || '';
          const body = `${scoreLine}。本场最佳：${top.name}（${teamTag}）${statLine}，Swish GIS ${top.gis.toFixed(1)}`;
          await broadcastToAll('本场最佳表现', body, {
            type: 'mvp_performance',
            gameId: String(gameId),
            ...(top.playerId && { playerId: top.playerId }),
            awayScore: Number.isFinite(as) ? as : undefined,
            homeScore: Number.isFinite(hs) ? hs : undefined,
            awayAbbreviation: awayTeam?.abbreviation,
            homeAbbreviation: homeTeam?.abbreviation,
            mvpPoints: top.points,
            mvpRebounds: top.rebounds,
            mvpAssists: top.assists,
            mvpGis: top.gis,
          });
          logger.info({ component: 'push', alert: 'mvpGis', gameId, playerName: top.name, gis: top.gis }, 'MVP GIS alert sent');
        }
      }
    }
  }

  if (closeGameAlerted.size > 500) {
    for (const k of closeGameAlerted) {
      if (!k.startsWith(dateKey)) closeGameAlerted.delete(k);
    }
  }
  if (mvpNotified.size > 500) {
    for (const k of mvpNotified) {
      if (!k.startsWith(dateKey)) mvpNotified.delete(k);
    }
  }
}

module.exports = {
  registerToken,
  unregisterToken,
  getTokenCount,
  runScheduledChecks,
};
