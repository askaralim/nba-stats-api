// Build a small, read-only input for postgame summaries from a Swish game.
function recap(game, lines, names) {
  const sides = [game.away_id, game.home_id];
  const winner = Number(game.home_score > game.away_score);
  const half = start => game.periods[start].map((n, i) => n + game.periods[start + 1][i]);
  const leaders = sides.map(id => {
    const p = lines.filter(x => x.game_id === game.game_id && x.team_id === id)
      .sort((a,b) => b.gis - a.gis || b.pts - a.pts)[0];
    if (!p) throw new Error('Missing player lines for ' + id);
    const { pts, reb, ast, stl, blk, tov, fgm, fga } = p;
    return { name: names.get(p.player_id), pts, reb, ast, stl, blk, tov, fgm, fga };
  });
  const moments = [];
  if (['verified','reconstructed'].includes(game.event_quality)) {
    for (const h of game.highlights) {
      if (h.kind === 'run') {
        moments.push({ kind: 'run', team: sides[winner], points: h.length,
          before: h.from.before, after: h.to.after, periods: [h.from.quarter, h.to.quarter] });
      } else if (h.kind === 'deficit') {
        moments.push({ kind: 'deficit', team: sides[winner], quarter: h.quarter,
          points: Math.abs(h.after[0] - h.after[1]) });
      } else if (game.event_quality === 'verified' && ['lead','tie'].includes(h.kind)) {
        moments.push({ kind: h.kind, team: sides[h.side], player: names.get(h.player),
          quarter: h.quarter, clock: h.clock, before: h.before, after: h.after });
      }
    }
  }
  return { away: sides[0], home: sides[1], winner: sides[winner],
    final: [game.away_score, game.home_score], firstHalf: half(0), secondHalf: half(2),
    overtime: game.periods.slice(4), leaders, quality: game.event_quality, moments };
}


function recapPrompt(facts, teams) {
  const labels = Object.fromEntries([facts.away, facts.home].map(id => [id, teams.get(id)]));
  return [
    '写一段 80 至 140 字的中文 NBA 赛后回顾。所有成对数据按客队、主队排列，leaders 为两队 GIS 最高的球员。',
    '优先写改变走势的一个片段，再用一名球员的具体表现解释看点。没有片段时用半场或加时分差。',
    'lead 是此后未再被追平的领先得分，tie 是追平，run 是连续得分，deficit 是胜方最大落后。',
    '仅 verified 可引用具体时钟。禁止猜测出手方式、战术、因果或未记录的回合。只输出正文。',
    JSON.stringify({ teams: labels, ...facts })
  ].join('\n');
}

module.exports = { recap, recapPrompt };
