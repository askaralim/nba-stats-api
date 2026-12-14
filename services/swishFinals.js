const db = require('../config/db');
const { getTeamNameZhCn } = require('../utils/teamTranslations');

function teamName(name) {
  return getTeamNameZhCn(name.split(' ').at(-1));
}

async function performers(gameIds) {
  const { rows } = await db.query(
    `SELECT p.player_id AS id, p.name, p.headshot, s.game_id AS "competitionId",
            t.abbreviation AS "teamAbbreviation", t.name AS team, s.gis::float AS gis,
            s.pts AS points, s.reb AS rebounds, s.ast AS assists, s.stl AS steals,
            s.blk AS blocks, s.tov AS turnovers, s.fgm, s.fga, s.tpm, s.tpa, s.ftm, s.fta
       FROM public.player_games s JOIN public.players p USING (player_id)
       JOIN public.teams t ON t.espn_team_id = s.team_id
      WHERE s.game_id = ANY($1::text[])
      ORDER BY s.gis DESC, s.pts DESC, p.player_id`, [gameIds]
  );
  return rows.map(({ id, name, headshot, competitionId, teamAbbreviation, team, gis,
    points, rebounds, assists, steals, blocks, turnovers, fgm, fga, tpm, tpa, ftm, fta }) => ({
    id, name, headshot, competitionId, teamAbbreviation, teamNameZhCN: teamName(team), gis,
    stats: { points, rebounds, assists, steals, blocks, turnovers,
      fieldGoals: `${fgm}-${fga}`, threePointers: `${tpm}-${tpa}`, freeThrows: `${ftm}-${fta}` }
  }));
}

async function summary(id) {
  const { rows: [game] } = await db.query(
    `SELECT g.away_score, g.home_score, g.periods, a.name AS away, h.name AS home,
            p.name, s.pts, s.reb, s.ast, g.synced_at
       FROM public.games g
       JOIN public.teams a ON a.espn_team_id = g.away_id
       JOIN public.teams h ON h.espn_team_id = g.home_id
       JOIN public.player_games s ON s.game_id = g.game_id AND s.team_id =
         CASE WHEN g.away_score > g.home_score THEN g.away_id ELSE g.home_id END
       JOIN public.players p USING (player_id)
      WHERE g.game_id = $1 ORDER BY s.gis DESC, s.pts DESC, s.player_id LIMIT 1`, [id]
  );
  if (!game) return null;
  const ot = game.periods.length - 4;
  const score = `${teamName(game.away)} ${game.away_score}–${game.home_score} ${teamName(game.home)}`;
  const line = `${game.name} 得到 ${game.pts} 分、${game.reb} 篮板和 ${game.ast} 助攻。`;
  return { summary: `${score}${ot > 0 ? `（${ot} 次加时）` : ''}。${line}`, source: 'stats', generatedAt: game.synced_at };
}

// A player's team can change mid-season. Derive side and opponent from each game.
async function lastFive(playerId, names) {
  const { rows } = await db.query(
    `SELECT s.*, g.home_id, g.away_id, g.home_score, g.away_score, g.start_at,
            jsonb_array_length(g.periods) - 4 AS overtime, t.name, t.abbreviation, t.logo_url
       FROM public.player_games s JOIN public.games g USING (game_id)
       JOIN public.teams t ON t.espn_team_id = CASE WHEN s.team_id = g.home_id THEN g.away_id ELSE g.home_id END
       WHERE s.player_id = $1 AND g.status='STATUS_FINAL' AND g.phase=2
         AND g.season_end_year=(SELECT season_year FROM swish_v1.league_seasons WHERE is_current)
       ORDER BY g.start_at DESC LIMIT 5`, [playerId]);
  const pct = (m, a) => a ? (100*m/a).toFixed(1) : '0.0';
  const events = rows.map(r => {
    const home = r.team_id === r.home_id;
    const win = home === (r.home_score > r.away_score);
    const high = Math.max(r.home_score, r.away_score);
    const low = Math.min(r.home_score, r.away_score);
    return {
      eventId: r.game_id, gameDate: r.start_at, atVs: home ? 'vs' : '@',
      gameResult: win ? 'W' : 'L',
      score: high + '-' + low + (r.overtime ? ' ' + (r.overtime > 1 ? r.overtime : '') + 'OT' : ''),
      homeTeamId: r.home_id, awayTeamId: r.away_id, homeTeamScore: r.home_score, awayTeamScore: r.away_score,
      opponent: { id: home ? r.away_id : r.home_id, abbreviation: r.abbreviation,
        displayName: r.name, nameZhCN: teamName(r.name), logo: r.logo_url },
      stats: [r.pts, r.reb, r.ast, r.blk, r.stl, r.pf, r.tov,
        r.fgm+'-'+r.fga, pct(r.fgm,r.fga), r.tpm+'-'+r.tpa, pct(r.tpm,r.tpa),
        r.ftm+'-'+r.fta, pct(r.ftm,r.fta)].map(String)
    };
  });
  return {
    names, labels: ['PTS','REB','AST','BLK','STL','PF','TO','FG','FG%','3PT','3P%','FT','FT%'],
    displayNames: ['Points','Rebounds','Assists','Blocks','Steals','Fouls','Turnovers',
      'Field Goals Made-Attempted','Field Goal Percentage','3-Point Field Goals Made-Attempted',
      '3-Point Field Goal Percentage','Free Throws Made-Attempted','Free Throw Percentage'],
    events
  };
}

module.exports = { performers, summary, lastFive };
