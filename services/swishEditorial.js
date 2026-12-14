const db = require('../config/db');
const { loadOrGenerate } = require('./editorialStore');
const ai = require('./openaiService');
const cache = require('./responseCache');
const logger = require('../utils/logger');
const { getTeamNameZhCn } = require('../utils/teamTranslations');

const pending = new Map();
const model = 'gpt-6.2-sol';

async function write(prompt, limit) {
  const res = await fetch(ai.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ai.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, reasoning_effort: 'low', max_completion_tokens: limit,
      messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw Object.assign(new Error('Gateway error'), { status: res.status });
  const { choices, usage } = await res.json();
  if (usage) logger.info({ component: 'editorial', model, task: limit === 800 ? 'briefs' : 'recap',
    input: usage.prompt_tokens, output: usage.completion_tokens, total: usage.total_tokens }, 'Model usage');
  const choice = choices?.[0];
  if (choice?.finish_reason !== 'stop' || !choice.message?.content) throw new Error('Incomplete response');
  return choice.message.content.trim();
}

async function once(key, work) {
  if (!pending.has(key)) {
    pending.set(key, work().finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

// Check the numbers against this player's own line, never the entire batch.
function supported(text, facts) {
  if (typeof text !== 'string' || !/[一-龥]/.test(text) ||
      /[\n#*]|绝杀|锁定胜局|关键时刻|手感火热|攻防两端|统治力|全场最高|表现出色|关键先生|生涯|纪录/.test(text)) return false;
  const numbers = JSON.stringify(facts).match(/\d+(?:\.\d+)?/g) || [];
  const used = text.match(/\d+(?:\.\d+)?/g) || [];
  return used.length >= 2 && used.every(n => numbers.includes(n));
}

function playerFacts(p) {
  const s = p.stats;
  const [fg, fga] = String(s.fieldGoals).split('-').map(Number);
  const [three, attempts] = String(s.threePointers).split('-').map(Number);
  const [ft, fta] = String(s.freeThrows).split('-').map(Number);
  const facts = [s.points+'分',s.rebounds+'篮板',s.assists+'助攻',s.steals+'抢断',s.blocks+'盖帽',s.turnovers+'失误'];
  if (fga) facts.push(`投篮${fga}投${fg}中`);
  if (attempts) facts.push(`三分${attempts}投${three}中，得到${three*3}分`);
  if (fga > attempts) facts.push(`两分球${fga-attempts}投${fg-three}中`);
  if (attempts && fga > attempts) facts.push(`两分与三分出手数相差${Math.abs(fga-2*attempts)}次`);
  if (fta) facts.push(`罚球${fta}罚${ft}中`);
  if (s.points >= 10 && s.rebounds >= 10 && s.assists >= 7 && s.assists < 10)
    facts.push(`距三双差${10-s.assists}次助攻`);
  return facts;
}

async function generateBriefs(players) {
  if (!ai.apiKey || !players.length) return players;
  const rows = players.map(p => ({ p, key: 'brief:' + model + ':' + p.competitionId + ':' + p.id + ':' + JSON.stringify(p.stats) }));
  const missing = rows.filter(r => cache.get(r.key) === null);
  if (missing.length) await once(missing.map(r => r.key).join('|'), async () => {
    const input = missing.map(({p}) => playerFacts(p));
    let notes = [];
    try {
      const output = await write([
        '你是中文篮球编辑。每行是一名球员。按原顺序输出等长 JSON 字符串数组，不要 Markdown。',
        '卡片已有姓名、得分、篮板、助攻。每条只写一句20到38字的新发现，不写姓名、序号。用阿拉伯数字。',
        '像给看过球的朋友讲一个细节。优先选最能体现特点的对照：三分与两分准度、助攻与失误、得分来源、冲击三双或抢断和封盖。句式自然、有变化。',
        '只用本行事实，至少两个数字。不要跨行，不评价战术、胜负、排名或时段，不凑形容词，不用冒号和分号。',
        JSON.stringify(input)
      ].join('\n'), 800);
      const result = JSON.parse(output);
      if (Array.isArray(result) && result.length === input.length) notes = result;
    } catch (e) {
      logger.warn({ component: 'briefs', reason: e.status || e.name }, 'Using statistical notes');
    }
    missing.forEach(({key}, i) => {
      const shooting = typeof notes[i] === 'string' ? [...notes[i].matchAll(/(\d+)投(\d+)中/g)] : [];
      const ok = supported(notes[i], input[i]) && notes[i].length <= 55 &&
        shooting.every(([line]) => input[i].some(f => f.includes(line))) &&
        !/胜|逆转|末节|全队|对手得分|命中率.*%/.test(notes[i]);
      cache.set(key, ok ? notes[i] : '', ok ? 86400000 : 120000);
    });
  });
  return rows.map(({p,key}) => ({ ...p, insight: cache.get(key) || undefined }));
}

async function briefs(players) {
  if (!players.length || process.env.SWISH_RDS_FINALS !== 'true') return generateBriefs(players);
  const key = p => `brief:${p.competitionId}:${p.id}`;
  const byKey = new Map(players.map(p => [key(p), p]));
  const stored = await loadOrGenerate([...byKey.keys()], model, async missing => {
    const notes = await generateBriefs(missing.map(k => byKey.get(k)));
    return notes.filter(n => n.insight).map(n => ({ key: key(n), body: n.insight }));
  });
  return players.map(p => ({ ...p, insight: stored.get(key(p))?.body }));
}

async function collectedGame(id) {
  const { rows } = await db.query(
    `SELECT t.name, g.periods, g.event_quality, g.highlights, s.pts, s.tpm, s.oreb,
            p.name AS player, l.pts AS points, l.reb, l.ast
       FROM public.games g JOIN public.team_games s USING (game_id)
       JOIN public.teams t ON t.espn_team_id=s.team_id
       JOIN LATERAL (SELECT * FROM public.player_games x WHERE x.game_id=g.game_id
         AND x.team_id=s.team_id ORDER BY x.pts DESC, x.gis DESC LIMIT 1) l ON true
       JOIN public.players p ON p.player_id=l.player_id
      WHERE g.game_id=$1 AND g.status='STATUS_FINAL' ORDER BY (s.team_id=g.away_id) DESC`, [id]);
  if (rows.length !== 2) return null;
  const { periods, event_quality, highlights } = rows[0];
  const deficit = ['verified','reconstructed'].includes(event_quality) && highlights.find(h => h.kind === 'deficit');
  return {
    teams: rows.map(r => ({ name: getTeamNameZhCn(r.name.split(' ').at(-1)), score: r.pts,
      threes: r.tpm, offensive: r.oreb, player: `${r.player} ${r.points}分${r.reb}篮板${r.ast}助攻` })),
    periods, deficit: deficit ? Math.abs(deficit.after[0]-deficit.after[1]) : 0
  };
}

function fromBox(game, box) {
  const sides = [game.awayTeam, game.homeTeam];
  const totals = [box.teamStatistics?.team1, box.teamStatistics?.team2];
  return {
    teams: sides.map(t => {
      const row = totals.find(x => x?.teamAbbreviation === t.abbreviation);
      return { name: t.nameZhCN || getTeamNameZhCn(t.name), score: Number(t.score),
        threes: row?.threePointers?.split('-')[0], offensive: row?.offensiveRebounds };
    }),
    periods: (sides[0].periods || []).map(({period,score}) =>
      [score, sides[1].periods?.find(x => x.period === period)?.score])
  };
}

function story({ teams, periods, deficit }) {
  const w = Number(teams[1].score > teams[0].score);
  const win = teams[w], lose = teams[1-w];
  const final = `${win.name}${win.score}比${lose.score}击败${lose.name}。`;
  const facts = [];
  if (deficit) facts.push(`${win.name}最多落后${deficit}分`);
  const valid = periods.length >= 4 && teams.every((t,i) => periods.every(q => Number.isInteger(q[i])) &&
    periods.reduce((sum,q) => sum+q[i],0) === t.score);
  if (valid) {
    const sum = [0,0];
    periods.forEach((q,i) => {
      sum[0]+=q[0]; sum[1]+=q[1];
      const label = ['首节','第二节','第三节','第四节'][i] || (periods.length === 5 ? '加时' : '第'+(i-3)+'个加时');
      const margin = sum[w]-sum[1-w];
      const diff = q[w]-q[1-w];
      facts.push(`${label}${win.name}单节${q[w]}比${q[1-w]}，${diff>=0?'净胜':'净负'}${Math.abs(diff)}分，节末${sum[w]}比${sum[1-w]}，${margin === 0 ? '战平' : (margin>0?'领先':'落后')+Math.abs(margin)+'分'}`);
    });
  }
  for (const t of teams) {
    if (t.player) facts.push(t.name+'的'+t.player);
    if (t.threes != null) facts.push(t.name+'投进'+t.threes+'记三分');
    if (t.offensive != null) facts.push(t.name+'抢到'+t.offensive+'个前场篮板');
  }
  if (win.threes != null && lose.threes != null) {
    const gap = Number(win.threes)-Number(lose.threes);
    if (gap) facts.push(`${win.name}比${lose.name}${gap>0?'多':'少'}进${Math.abs(gap)}记三分，三分得分相差${Math.abs(gap)*3}分`);
  }
  let turningPoint = '';
  if (valid) {
    const last = periods.length - 1;
    const q = periods[last];
    const before = win.score - lose.score - q[w] + q[1-w];
    if (last > 3) {
      turningPoint = `${win.name}在${last === 4 ? '加时赛' : '最后一个加时'}打出${q[w]}比${q[1-w]}。`;
    } else if (before <= 0) {
      turningPoint = `${win.name}前三节${before ? '落后'+Math.abs(before)+'分' : '与对手战平'}，末节打出${q[w]}比${q[1-w]}。`;
    } else {
      const half = periods[0][w]+periods[1][w]-periods[0][1-w]-periods[1][1-w];
      if (half < 0) turningPoint = `${win.name}从半场落后${-half}分到第三节结束领先${before}分。`;
    }
  }
  const fallback = turningPoint + final +
    (win.player ? `${win.name}的${win.player}。` : '');
  return { final, facts, fallback, overtime: valid && periods.length > 4 };
}

async function summary(game) {
  const {final, facts, fallback, overtime} = story(game);
  if (ai.apiKey && facts.length) {
    try {
      const body = await write([
        '你是中文篮球记者。终场句由系统另附，只写此前的两三句战报正文，60至110字，直接输出。',
        '从最改变分差的阶段切入，交代之前和之后谁领先。加时比赛必须写加时。再写一项最能解释比赛的球员或两队数据对照。不要逐节报数。',
        '只引用给定事实和阿拉伯数字，保留球员原名。禁止猜测回合、时钟、战术、因果、得分发生时段或排名。用第三节等中文节次。禁止从开局平分写起，不要标题、套话和终场句。',
        final, ...facts
      ].join('\n'), 420);
      const names = body.match(/[A-Za-z]+/g) || [];
      if (names.every(name => facts.some(f => f.includes(name))) && /[。！]$/.test(body) && body.length <= 155 && supported(body.replace(/第[1-4]节/g, ''), facts) && !/失误|\d+:\d+|击败|战胜|险胜/.test(body) &&
          overtime === body.includes('加时')) {
        return { summary: body + '最终，' + final, source: 'ai' };
      }
    } catch (e) {
      logger.warn({ component: 'recap', reason: e.status || e.name }, 'Using statistical recap');
    }
  }
  return { summary: fallback, source: 'stats' };
}

async function savedSummary(id, game) {
  const key = 'game:' + id;
  let fallback;
  const stored = await loadOrGenerate([key], model, async () => {
    const result = await summary(game);
    if (result.source === 'ai') return [{ key, body: result.summary }];
    fallback = result;
    return [];
  });
  const row = stored.get(key);
  if (row) return { summary: row.body, source: 'ai', generatedAt: row.saved_at.toISOString() };
  return { summary: fallback?.summary || story(game).fallback, source: 'stats', generatedAt: new Date().toISOString() };
}

module.exports = { savedSummary, collectedGame, fromBox, story, summary, briefs, once };
