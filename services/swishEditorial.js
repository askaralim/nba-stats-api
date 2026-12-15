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
      /[\n#*]|绝杀|锁定胜局|关键时刻|手感火热|攻防两端|统治力|全场最高|表现出色|关键先生|生涯|纪录|历史|大心脏|展现|彰显|不容忽视|压哨|反击|命中率|[；：%]/.test(text)) return false;
  const numbers = JSON.stringify(facts).match(/\d+(?:\.\d+)?/g) || [];
  const used = text.match(/\d+(?:\.\d+)?/g) || [];
  return used.length >= 2 && used.every(n => numbers.includes(n));
}

// Read only the locked, unsaved players using the same connection as the write.
// A historical game must never be compared with appearances that came after it.
async function playerContext(client, players) {
  const { rows } = await client.query(
    `SELECT s.game_id, s.player_id, s.pts, s.reb, s.ast, s.fgm, s.tpm, s.oreb,
            t.fgm AS baskets, t.tpm AS threes, t.oreb AS offensive, recent.previous
       FROM unnest($1::text[], $2::text[]) k(game_id,player_id)
       JOIN public.player_games s USING (game_id,player_id)
       JOIN public.games g ON g.game_id=s.game_id AND g.status='STATUS_FINAL'
       JOIN public.team_games t ON t.game_id=s.game_id AND t.team_id=s.team_id
       LEFT JOIN LATERAL (
         SELECT array_agg(last5.pts) AS previous FROM (
           SELECT x.pts FROM public.player_games x JOIN public.games prev USING(game_id)
           WHERE x.player_id=s.player_id AND prev.start_at < g.start_at AND prev.status='STATUS_FINAL'
             AND prev.phase=g.phase AND prev.season_end_year=g.season_end_year
           ORDER BY prev.start_at DESC LIMIT 5
         ) last5
       ) recent ON true`, [players.map(p => p.competitionId), players.map(p => p.id)]);
  return new Map(rows.map(r => [r.game_id + ':' + r.player_id, r]));
}

function angles(p, context) {
  const r = context?.get(p.competitionId + ':' + p.id);
  if (!r || r.pts !== p.stats.points || r.reb !== p.stats.rebounds || r.ast !== p.stats.assists ||
      r.fgm !== Number(p.stats.fieldGoals?.split('-')[0]) ||
      r.tpm !== Number(p.stats.threePointers?.split('-')[0])) return [];
  const facts = [];
  const involved = r.fgm + r.ast;
  if (r.tpm >= 4 && r.tpm * 3 >= r.threes && r.tpm <= r.threes)
    facts.push(`全队命中${r.threes}记三分，他投进${r.tpm}记，队友合计${r.threes-r.tpm}记`);
  if (r.oreb >= 4 && r.oreb * 3 >= r.offensive && r.oreb <= r.offensive)
    facts.push(`全队${r.offensive}个前场篮板，他抢到${r.oreb}个`);
  if (r.previous?.length === 5) {
    const avg = r.previous.reduce((sum, n) => sum+n, 0) / 5;
    if (r.pts >= avg + 8) facts.push(`此前5次出场场均${avg}分，本场得到${r.pts}分`);
  }
  if (r.ast && involved <= r.baskets && involved >= r.baskets * 0.4)
    facts.push(`全队${r.baskets}个运动战进球，他投进${r.fgm}球、助攻${r.ast}球，直接参与${involved}球`);
  return facts;
}

function playerFacts(p) {
  const s = p.stats;
  const [fg, fga] = String(s.fieldGoals).split('-').map(Number);
  const [three, attempts] = String(s.threePointers).split('-').map(Number);
  const [ft, fta] = String(s.freeThrows).split('-').map(Number);
  const facts = [[s.points,'分'],[s.rebounds,'篮板'],[s.assists,'助攻'],[s.steals,'抢断'],
    [s.blocks,'盖帽'],[s.turnovers,'失误']].filter(([n]) => Number.isFinite(n)).map(([n,k]) => n+k);
  if (fga) facts.push(`投篮${fga}投${fg}中`);
  if (attempts) facts.push(`三分${attempts}投${three}中，得到${three*3}分`);
  if (fga > attempts) facts.push(`两分球${fga-attempts}投${fg-three}中，拿到${2*(fg-three)}分`);
  if (fta) facts.push(`罚球${fta}罚${ft}中`);
  if (s.points >= 10 && s.rebounds >= 10 && s.assists >= 7 && s.assists < 10)
    facts.push(`距三双差${10-s.assists}次助攻`);
  return facts;
}

function validBrief(text, p, facts, comparisons) {
  if (!supported(text, facts) || text.length > 52 || !/。$/.test(text) ||
      /胜|逆转|末节|对手|本赛季|连得|包办全部|全场唯一/.test(text)) return false;
  for (const [,zone,line] of text.matchAll(/(三分球?|两分球?|罚球|投篮|外线)?(\d+[投罚]\d+中)/g)) {
    const label = zone === '外线' || zone === '三分球' ? '三分' : zone;
    if (!facts.some(f => (!label || f.startsWith(label)) && f.match(/\d+[投罚]\d+中/)?.[0] === line)) return false;
  }
  const stats = { 助攻:'assists', 失误:'turnovers', 封盖:'blocks', 盖帽:'blocks', 抢断:'steals' };
  for (const [,n,label] of text.matchAll(/(\d+)次?(助攻|失误|封盖|盖帽|抢断)/g)) {
    if (label === '助攻' && text.includes('差'+n+'次助攻') && facts.includes('距三双差'+n+'次助攻')) continue;
    if (Number(n) !== p.stats[stats[label]]) return false;
  }
  if (/没有失误|零失误/.test(text) && p.stats.turnovers !== 0) return false;
  if (/球队|全队|队友|参与|此前|场均|前场篮板/.test(text)) {
    const numbers = text.match(/\d+(?:\.\d+)?/g);
    const matches = comparisons.some(angle => {
      if (/场均|此前/.test(text)) {
        const avg = angle.match(/场均[\d.]+分/)?.[0];
        return avg && /5(?:次出场|场)/.test(text) && text.includes(avg);
      }
      if (/前场篮板/.test(text) && !angle.includes('前场篮板')) return false;
      if (/参与/.test(text) && !angle.includes('参与')) return false;
      if (/三分/.test(text) && !angle.includes('三分')) return false;
      return (angle.match(/\d+/g) || []).filter(n => numbers.includes(n)).length >= 2;
    });
    if (!matches) return false;
  }
  return !/^\d+分[，、 ]*\d+个?篮板/.test(text);
}

async function generateBriefs(players, context) {
  if (!ai.apiKey || !players.length) return players;
  const rows = players.map(p => ({ p, key: 'brief:' + model + ':' + p.competitionId + ':' + p.id + ':' + JSON.stringify(p.stats) }));
  const missing = rows.filter(r => cache.get(r.key) === null);
  if (missing.length) await once(missing.map(r => r.key).join('|'), async () => {
    const comparisons = missing.map(({p}) => angles(p, context));
    const input = missing.map(({p}, i) => [...comparisons[i], ...playerFacts(p)]);
    let notes = [];
    try {
      const output = await write([
        '你是中文篮球编辑。每行是一名球员。按原顺序输出等长 JSON 字符串数组，不要 Markdown。',
        '读者已看过姓名、得分、篮板、助攻。挑一个只有多看一眼才发现的细节，写成一句18到42字的球评，句号收尾。',
        '先看这场与此前5次出场的反差、他占全队多少、队友合计与他个人的对照。没有这些事实，再选两分和三分的差异或传球失误对照。不要把一排统计换成一句话。',
        '全队进球只算运动战，不能说成全队得分。此前5次出场不能说成赛季平均。用给出的原数字，不算比例。至少两个阿拉伯数字。',
        '每行独立，不写姓名、序号、球队名、胜负、排名或时段。不要虚构打法或因果。少形容词，十条之间变换切入点。',
        JSON.stringify(input)
      ].join('\n'), 800);
      const result = JSON.parse(output);
      if (Array.isArray(result) && result.length === input.length) notes = result;
    } catch (e) {
      logger.warn({ component: 'briefs', reason: e.status || e.name }, 'Using statistical notes');
    }
    missing.forEach(({key}, i) => {
      const ok = validBrief(notes[i], missing[i].p, input[i], comparisons[i]);
      cache.set(key, ok ? notes[i] : '', ok ? 86400000 : 120000);
    });
  });
  return rows.map(({p,key}) => ({ ...p, insight: cache.get(key) || undefined }));
}

async function briefs(players) {
  if (!players.length || process.env.SWISH_RDS_FINALS !== 'true') return generateBriefs(players);
  const key = p => `brief:${p.competitionId}:${p.id}`;
  const byKey = new Map(players.map(p => [key(p), p]));
  const fallback = new Map();
  const stored = await loadOrGenerate([...byKey.keys()], model, async (missing, client) => {
    const batch = missing.map(k => byKey.get(k));
    const context = await playerContext(client, batch);
    for (const p of batch) {
      const angle = angles(p, context)[0];
      if (angle) fallback.set(key(p), angle + '。');
    }
    const notes = await generateBriefs(batch, context);
    return notes.filter(n => n.insight).map(n => ({ key: key(n), body: n.insight }));
  });
  return players.map(p => ({ ...p, insight: stored.get(key(p))?.body || fallback.get(key(p)) }));
}

async function collectedGame(id) {
  const { rows } = await db.query(
    `SELECT t.name, g.periods, g.event_quality, g.highlights, s.pts, s.tpm, s.ftm, s.fgm, s.fga, s.oreb,
            p.name AS player, l.pts AS points, l.reb, l.ast,
            (SELECT jsonb_object_agg(x.player_id, a.name)
               FROM public.player_games x JOIN public.players a USING(player_id)
              WHERE x.game_id=g.game_id AND x.team_id=s.team_id) AS names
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
      threes: r.tpm, made: r.fgm, attempts: r.fga, free: r.ftm, offensive: r.oreb, names: r.names,
      player: `${r.player} ${r.points}分${r.reb}篮板${r.ast}助攻` })),
    periods, deficit: deficit ? Math.abs(deficit.after[0]-deficit.after[1]) : 0,
    highlights: event_quality === 'verified' ? highlights : []
  };
}

function fromBox(game, box) {
  const sides = [game.awayTeam, game.homeTeam];
  const totals = [box.teamStatistics?.team1, box.teamStatistics?.team2];
  return {
    teams: sides.map(t => {
      const row = totals.find(x => x?.teamAbbreviation === t.abbreviation);
      const [made, attempts] = (row?.fieldGoals || '').split('-').map(Number);
      return { name: t.nameZhCN || getTeamNameZhCn(t.name), score: Number(t.score), made, attempts,
        threes: row?.threePointers?.split('-').map(Number)[0], free: row?.freeThrows?.split('-').map(Number)[0],
        offensive: row?.offensiveRebounds };
    }),
    periods: (sides[0].periods || []).map(({period,score}) =>
      [score, sides[1].periods?.find(x => x.period === period)?.score])
  };
}

// Clocks and scoring credit come directly from verified plays. Don't ask the
// writer to infer a shot type or player from the period totals.
function gameMoment(highlights, w, win, periods) {
  const h = highlights.find(e => e.kind === 'lead' && e.side === w && e.quarter >= 4);
  const other = 1-w;
  if (h && h.quarter <= periods.length && h.before[w] <= h.before[other] &&
      h.after[w] > h.after[other] && h.after[other] === h.before[other]) {
    const points = h.after[w] - h.before[w];
    const actor = win.names?.[h.player];
    const period = h.quarter === 4 ? '第四节' : periods.length === 5 ? '加时赛' : '第'+(h.quarter-4)+'个加时';
    const time = h.clock.replace(/^0:/, '').replace(':', '分').replace(/\.0$/, '');
    const when = Number(time) === 0 ? period+'结束时' : period+'还剩'+time+'秒';
    const scorer = actor ? `${actor} ${h.steal ? '抢断后' : ''}拿到${points}分，` : '';
    const lead = h.before[w] === h.before[other] ? '领先' : '反超';
    return `${when}，${scorer}${win.name}以${h.after[w]}比${h.after[other]}${lead}，此后再没被追平。`;
  }
  const run = highlights.find(e => e.kind === 'run' && e.from.quarter === e.to.quarter && e.from.quarter <= 4);
  if (!run || periods.length > 4 || run.from.before[w] - run.from.before[other] >= 15) return '';
  const before = run.from.before, after = run.to.after;
  const period = ['首节','第二节','第三节','第四节'][run.from.quarter-1];
  return `${period}，${win.name}连得${run.length}分，把比分从${before[w]}比${before[other]}改写成${after[w]}比${after[other]}。`;
}

// Two-pointers, threes and free throws are disjoint. Paint and fast-break
// points overlap those categories and cannot be added to explain the margin.
function scoringEdge(win, lose) {
  if (![win, lose].every(t => 2*t.made + t.threes + t.free === t.score)) return '';
  const threes = win.threes - lose.threes;
  const free = win.free - lose.free;
  if (win.made === lose.made && threes > 0 && free > 0) {
    const volume = win.attempts < lose.attempts ? `${win.name}少出手${lose.attempts-win.attempts}次，却和${lose.name}` : '两队';
    return `${volume}同样投进${win.made}球。${win.name}多进${threes}记三分，罚球也多中${free}个。`;
  }
  const edges = [['两分球',2*(win.made-lose.made-threes)], ['三分球',3*threes],
    ['罚球',free]].sort((a,b) => b[1]-a[1]);
  const [label, gap] = edges[0];
  const rest = win.score - lose.score - gap;
  const others = edges.slice(1).map(e => e[0]).join('和');
  const balance = rest === 0 ? '两队打平' : (rest > 0 ? win.name : lose.name)+'多拿'+Math.abs(rest)+'分';
  return `${win.name}靠${label}多拿${gap}分，单看${others}，${balance}。`;
}

function story({ teams, periods, deficit, highlights = [] }) {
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
  const moment = valid ? gameMoment(highlights, w, win, periods) : '';
  const edge = scoringEdge(win, lose);
  if (edge) facts.push(edge);
  const detail = edge || (win.player ? `${win.name}的${win.player}。` : '');
  const fallback = (moment || turningPoint) + detail + (detail ? '最终，' : '') + final;
  return { final, facts, moment, fallback, overtime: valid && periods.length > 4 };
}

async function summary(game) {
  const {final, facts, moment, fallback, overtime} = story(game);
  if (ai.apiKey && facts.length) {
    try {
      const body = await write([
        '写给已经看过比分的球迷。像中文篮球记者复盘比赛，直接写两句正文，45至95字。系统另附终场句。',
        moment ? `系统会在你之前写下「${moment}」接着解释两队差距，不重复这个回合。` :
          '开头直奔转折，写清领先方和分差如何改变。有加时就交代加时，不按节复述。',
        '挑一个光看比分猜不到的对照。尤其留意某项得分优势超过总分差，另一队从哪里补回来。也可以写输球方的亮点。句子有长短，不下空泛结论。',
        '只用下面的原数字、原姓名和明确给出的对照。保留比分顺序。球员数据全是全场统计，不能拆给某节。不要编投篮方式、回合、时间、战术、因果或排名。用中文节次和阿拉伯数字，不加标题。',
        final, ...facts
      ].join('\n'), 420);
      const names = body.match(/[A-Za-z]+/g) || [];
      const scores = body.match(/\d+比\d+/g) || [];
      const margins = [...body.matchAll(/(?:领先|落后|净胜|净负|多拿|多进|少进|多中|少出手)\d+(?:分|记|个|次)/g)];
      if (names.every(name => facts.some(f => f.includes(name))) && /[。！]$/.test(body) && body.length <= 135 &&
          supported(body, facts) && !/失误|\d+:\d+|击败|战胜|险胜|还剩|绝平|连得|扣篮|跳投|三分命中率/.test(body) &&
          scores.every(score => facts.some(f => f.match(/\d+比\d+/g)?.includes(score))) &&
          margins.every(([claim]) => facts.some(f => f.includes(claim))) &&
          overtime === (moment + body).includes('加时')) {
        return { summary: moment + body + '最终，' + final, source: 'ai' };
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
