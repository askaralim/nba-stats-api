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
  if (usage) logger.info({ component: 'editorial', model, task: limit >= 800 ? 'briefs' : 'recap',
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
            s.fga, s.fta, t.pts AS team_pts, t.fga AS team_fga, t.fta AS team_fta, recent.previous
       FROM unnest($1::text[], $2::text[]) k(game_id,player_id)
       JOIN public.player_games s USING (game_id,player_id)
       JOIN public.games g ON g.game_id=s.game_id AND g.status='STATUS_FINAL'
       JOIN public.team_games t ON t.game_id=s.game_id AND t.team_id=s.team_id
       LEFT JOIN LATERAL (
         SELECT array_agg(last5.pts) AS previous FROM (
           SELECT x.pts FROM public.player_games x JOIN public.games prev USING(game_id)
           WHERE x.player_id=s.player_id AND prev.start_at < g.start_at AND prev.status='STATUS_FINAL'
             AND x.minutes > 0 AND prev.phase=g.phase AND prev.season_end_year=g.season_end_year
           ORDER BY prev.start_at DESC LIMIT 5
         ) last5
       ) recent ON true`, [players.map(p => p.competitionId), players.map(p => p.id)]);
  return new Map(rows.map(r => [r.game_id + ':' + r.player_id, r]));
}

function efficiency(p, context) {
  const s = p.stats;
  if (!s) return [];
  const [fg, fga] = String(s.fieldGoals).split('-').map(Number);
  const [three, attempts] = String(s.threePointers).split('-').map(Number);
  const [ft, fta] = String(s.freeThrows).split('-').map(Number);
  const pct = n => Number((100 * n).toFixed(1)) + '%';
  const facts = [];
  const r = context?.get(p.competitionId + ':' + p.id);
  const match = r && r.pts === s.points && r.reb === s.rebounds && r.ast === s.assists &&
    r.fgm === fg && r.tpm === three && r.fga === fga && r.fta === fta;
  if (match && r.oreb >= 3) facts.push(r.oreb + '个前场篮板');
  if (match && r.previous?.length === 5) {
    const avg = r.previous.reduce((sum, n) => sum+n, 0) / 5;
    if (s.points >= avg + 8) facts.push(`此前5次出场场均${avg}分，本场${s.points}分，比此前场均多${Number((s.points-avg).toFixed(1))}分`);
  }
  if (fg <= fga && three <= fg && three <= attempts && attempts <= fga &&
      fg-three <= fga-attempts && ft <= fta && 2*fg + three + ft === s.points && fga > 0) {
    const shots = fga + 0.44 * fta;
    const ts = s.points / (2 * shots);
    if (match && r.team_fga > fga && r.team_fta >= fta && r.team_pts >= s.points) {
      const others = (r.team_pts - s.points) / (2 * (r.team_fga - fga + 0.44 * (r.team_fta - fta)));
      if (shots >= 15 && Math.abs(ts - others) >= 0.05)
        facts.push(`真实命中率${pct(ts)}，其余队友合计真实命中率${pct(others)}`);
      if (s.points >= 0.25 * r.team_pts && s.points > 0)
        facts.push(`承担全队${pct(fga/r.team_fga)}的投篮出手，拿下全队${pct(s.points/r.team_pts)}的得分`);
    }
    facts.push(`${fga}次出手拿到${s.points}分，真实命中率${pct(ts)}`);
    if (attempts >= 4) facts.push(`有效命中率${pct((fg+three*0.5)/fga)}`);
  }
  if (s.assists >= 7 && s.turnovers <= 1)
    facts.push(`送出${s.assists}次助攻，${s.turnovers}次失误`);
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
  if (attempts) facts.push(`三分${attempts}投${three}中`);
  if (fga > attempts) facts.push(`两分球${fga-attempts}投${fg-three}中`);
  if (fta) facts.push(`罚球${fta}罚${ft}中`);
  if (s.points >= 10 && s.rebounds >= 10 && s.assists >= 7 && s.assists < 10)
    facts.push(`距三双差${10-s.assists}次助攻`);
  return facts;
}

function validBrief(text, p, facts, comparisons) {
  if (typeof text !== 'string' || /运动战进球|直接参与|队友合起来|光靠|光是|包办|投进或助攻|使用率|回合占有率/.test(text)) return false;
  const rates = [...text.matchAll(/(\d+(?:\.\d+)?)%/g)];
  const verified = comparisons.join('，');
  if (rates.some(([rate]) => !(verified.match(/\d+(?:\.\d+)?%/g) || []).includes(rate))) return false;
  for (const metric of ['真实命中率', '有效命中率']) {
    if (!text.includes(metric)) continue;
    const expected = verified.match(new RegExp(metric + '[\\d.]+%'))?.[0];
    if (!expected || !text.includes(expected)) return false;
  }
  if (rates.length && !/真实命中率|有效命中率|全队/.test(text)) return false;
  if (!supported(text.replace(/真实命中率|有效命中率|%/g, ''), facts) || text.length > 65 || !/。$/.test(text) ||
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
  if (/此前|场均|近5/.test(text)) {
    const avg = verified.match(/5次出场场均[\d.]+分/)?.[0];
    if (!avg || !text.includes(avg) || !text.includes(p.stats.points+'分')) return false;
  }
  if (text.includes('前场篮板') && !comparisons.some(f => f.includes('前场篮板') && text.includes(f))) return false;
  if (/球队|全队|队友/.test(text)) {
    if (!comparisons.some(f => /全队|队友/.test(f) && text.includes(f))) return false;
  }
  if (comparisons.length && !rates.length && !/此前5次出场场均|助攻.*失误|抢断.*盖帽|盖帽.*抢断|前场篮板.*抢断|抢断.*前场篮板/.test(text)) return false;
  return !/^\d+分[，、 ]*\d+个?篮板/.test(text);
}

async function generateBriefs(players, context) {
  if (!ai.apiKey || !players.length) return players;
  const rows = players.map(p => ({ p, key: 'brief-v2:' + model + ':' + p.competitionId + ':' + p.id + ':' + JSON.stringify(p.stats) }));
  const missing = rows.filter(r => cache.get(r.key) === null);
  if (missing.length) await once(missing.map(r => r.key).join('|'), async () => {
    const comparisons = missing.map(({p}) => efficiency(p, context));
    const input = missing.map(({p}, i) => [...comparisons[i], ...playerFacts(p)]);
    let notes = [];
    try {
      const output = await write([
        '你是中文篮球编辑。每行是一名球员。按原顺序输出等长 JSON 字符串数组，不要 Markdown。',
        '读者已看到得分篮板助攻。写一句有判断、有证据的篮球短评，30至60字，句号收尾。回答他凭什么扛起进攻，或这一场突破在哪，避免复述数据栏。',
        '优先选最突出的矛盾：大量出手下效率是否高过队友？爆发靠准还是投得多？高得分同时能否组织且少失误？4次以上抢断或盖帽优先写防守与前场篮板、效率或失误的反差。助攻上双要分析组织与失误代价。讲清数字的含义，不能只报命中率。不要每条套同一结构。',
        '真实命中率含罚球，有效命中率只体现运动战和三分加权。出手占比不是使用率。切勿把低效率写成高效。优先使用成对的比较事实。涉及队友、全队或此前5次出场，必须逐字复制该整条事实再点评。命中率名称与百分数紧接，完全照抄。',
        '禁止全队进球加助攻、队友剩余多少、单项得分对比往场总分、无依据的比赛过程及因果。不要把抢断加盖帽称为抢回球权。至少两个阿拉伯数字，只用原数值。',
        '每行独立，不写姓名、序号、球队名、胜负、排名或时段。不要虚构打法或因果。少形容词，十条之间变换切入点。',
        JSON.stringify(input)
      ].join('\n'), Math.max(800, input.length * 160));
      const result = JSON.parse(output);
      if (Array.isArray(result) && result.length === input.length) notes = result;
    } catch (e) {
      logger.warn({ component: 'briefs', reason: e.status || e.name }, 'Using statistical notes');
    }
    missing.forEach(({key}, i) => {
      if (typeof notes[i] === 'string') notes[i] = notes[i].replaceAll('；','，');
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
      const facts = efficiency(p, context);
      const angle = facts.find(f => f.includes('此前')) || facts.find(f => f.includes('真实命中率')) || facts.find(f => f.includes('助攻'));
      if (angle) fallback.set(key(p), angle + '。');
    }
    const notes = await generateBriefs(batch, context);
    return notes.filter(n => n.insight).map(n => ({ key: key(n), body: n.insight }));
  });
  return players.map(p => ({ ...p, insight: stored.get(key(p))?.body || fallback.get(key(p)) }));
}

async function collectedGame(id) {
  const { rows } = await db.query(
    `SELECT t.name, g.periods, g.event_quality, g.highlights, s.pts,
            s.fgm, s.fga, s.tpm AS threes, s.tov, s.oreb, s.paint, s.fast_break,
            l.blk AS blocks, l.stl AS steals, l.tov AS errors, l.fga AS attempts, l.fgm AS made,
            p.name AS player, l.pts AS points, l.reb, l.ast, l.tpm, l.tpa,
            snap.payload->'closingPlays' AS closing, revision.payload AS revision,
            revision.fetched_at AS revised_at,
            (SELECT jsonb_object_agg(x.player_id, a.name)
               FROM public.player_games x JOIN public.players a USING(player_id)
              WHERE x.game_id=g.game_id AND x.team_id=s.team_id) AS names
       FROM public.games g JOIN public.team_games s USING (game_id)
       JOIN public.teams t ON t.espn_team_id=s.team_id
       JOIN LATERAL (SELECT * FROM public.player_games x WHERE x.game_id=g.game_id
         AND x.team_id=s.team_id ORDER BY x.pts DESC, x.gis DESC LIMIT 1) l ON true
       JOIN public.players p ON p.player_id=l.player_id
       LEFT JOIN swish_v1.nba_snapshots snap ON snap.kind='game' AND snap.entity_id=g.game_id AND s.team_id=g.away_id
       LEFT JOIN swish_v1.nba_snapshots revision ON revision.kind='recap' AND revision.entity_id=g.game_id AND s.team_id=g.away_id
      WHERE g.game_id=$1 AND g.status='STATUS_FINAL' ORDER BY (s.team_id=g.away_id) DESC`, [id]);
  if (rows.length !== 2) return null;
  const { periods, event_quality, highlights, closing, revision, revised_at } = rows[0];
  const deficit = ['verified','reconstructed'].includes(event_quality) && highlights.find(h => h.kind === 'deficit');
  return {
    teams: rows.map(r => ({ name: getTeamNameZhCn(r.name.split(' ').at(-1)), score: r.pts,
      fgm: r.fgm, fga: r.fga, threes: r.threes, tov: r.tov, oreb: r.oreb,
      paint: r.paint, fastBreak: r.fast_break, blocks: r.blocks, steals: r.steals, errors: r.errors, attempts: r.attempts, made: r.made,
      names: r.names, leader: r.player, points: r.points, reb: r.reb, ast: r.ast, tpm: r.tpm, tpa: r.tpa })),
    periods, deficit: deficit ? Math.abs(deficit.after[0]-deficit.after[1]) : 0,
    highlights: event_quality === 'verified' ? highlights : [], closingPlays: closing || [],
    // Manually reviewed corrections leave the original, insert-only AI archive intact.
    revision: revision?.summary && rows.every((r,i) => r.pts === revision.score?.[i])
      ? { summary: revision.summary, source: 'ai', generatedAt: revised_at.toISOString() } : null
  };
}

function fromBox(game, box, closingPlays = []) {
  const sides = [game.awayTeam, game.homeTeam];
  return {
    teams: sides.map((t,i) => {
      const team = box.teams?.find(x => x.homeAway === (i ? 'home' : 'away'));
      const players = [...(team?.starters || []), ...(team?.bench || [])].filter(p => p.stats && !p.didNotPlay);
      const best = players.sort((a,b) => b.stats.points - a.stats.points)[0];
      const [tpm,tpa] = (best?.stats.threePointers || '').split('-').map(Number);
      return { name: t.nameZhCN || getTeamNameZhCn(t.name), score: Number(t.score),
        names: Object.fromEntries(players.map(p => [p.athleteId, p.name])),
        leader: best?.name, points: Number(best?.stats.points), reb: Number(best?.stats.rebounds),
        ast: Number(best?.stats.assists), tpm, tpa };
    }),
    periods: (sides[0].periods || []).map(({period,score}) =>
      [Number(score), Number(sides[1].periods?.find(x => x.period === period)?.score)]),
    closingPlays
  };
}

const clockText = clock => clock.replace(/^0:/, '').replace(':', '分').replace(/\.0$/, '') + '秒';
const periodText = n => n === 4 ? '末节' : n === 5 ? '加时赛' : '第'+(n-4)+'个加时';

// Prefer the last lead change, a shot to tie or take the lead, or the last
// challenge and reply. Don't frame late free throws in a blowout as decisive.
function closingSequence(plays, teams, w, period) {
  const margin = score => score[w] - score[1-w];
  const shotValue = p => p.action.includes('三分') ? 3 : p.action.includes('罚球') ? 1 : 2;
  if (!plays.length || !teams.every((t,i) => plays.at(-1).after[i] === t.score) ||
      !plays.every(p => p.quarter === period && teams[p.side]?.names?.[p.player])) return [];
  const lead = plays.findLastIndex(p => p.points && margin(p.before) <= 0 && margin(p.after) > 0);
  const chance = plays.findLastIndex(p => p.side !== w && p.action.endsWith('不中') &&
    margin(p.before) > 0 && margin(p.before) <= shotValue(p));
  const push = plays.findLastIndex(p => p.side !== w && p.points && margin(p.after) <= 6);
  const at = Math.max(lead, chance, push);
  if (at < 0) return [];
  const start = at === lead ? plays.findLastIndex((p,i) => i < at && p.points) : at - 1;
  const first = start >= 0 && ((at === lead && Math.abs(margin(plays[start].after)) <= 3) ||
    (at === push && plays[start].action === '抢断' && plays[start].player === plays[at].player)) ? start : at;
  const events = plays.slice(first, at + 1).filter(p => p.points || p === plays[at] || p.action === '抢断');
  if (at !== lead) {
    const rebound = plays[at+1];
    if (at === chance && rebound?.action === '防守篮板') events.push(rebound);
    const next = plays.find((p,i) => i > at && p.points);
    if (next?.side === w) events.push(next);
  }
  // A free throw followed by a tying basket can erase a two-possession
  // lead in seconds. Keep both scores, including the setup, in that case.
  if (at === lead && first >= 2 && plays[first-1].points === 1 &&
      plays[first-1].side !== w && plays[first-2].points && plays[first-2].side === w &&
      plays[first-2].clock === plays[first-1].clock && margin(plays[first-2].after) >= 4) {
    events.unshift(plays[first-2],plays[first-1]);
  }
  return events.map(p => {
    const team = teams[p.side], name = team.names[p.player], pass = team.names[p.assist];
    const pair = p.freeThrow === 1 && p.freeThrows === 2 && p.points === 1 && plays.some(x =>
      x.clock === p.clock && x.player === p.player && x.freeThrow === 2 && x.points === 1 && x.before[p.side] === p.after[p.side]);
    const after = [...p.after];
    if (pair) after[p.side]++;
    const time = clockText(p.clock);
    const action = pair ? '两罚全中' : p.action.endsWith('篮板') ? '抢下'+p.action : p.action;
    const gap = after[p.side] - after[1-p.side];
    const score = after[p.side]+'比'+after[1-p.side];
    const note = !p.points ? '' : gap === 0 ? `，追成${after[0]}平` :
      gap < 0 ? `，追至${score}` : margin(p.before) <= 0 && p.side === w ? `，${team.name}以${score}领先` : `，${score}`;
    const chanceToTie = p.action.endsWith('不中') && shotValue(p) === -gap;
    const setup = chanceToTie ? team.name+'只差'+(-gap)+'分，' : '';
    const line = `还剩${time}，${setup}${name}${pass ? '接'+pass+'传球' : ''}${action}${note}`;
    return { time, name, pass, action, line, gap, fact: `${team.name} ${line}（${score}，${gap === 0 ? '战平' :
      (gap < 0 ? '落后' : '领先')+Math.abs(gap)+'分'}${p.distance ? '，'+p.distance+'英尺' : ''}）` };
  });
}

// Older snapshots may only have one verified highlight.
function gameMoment(highlights, w, win, periods) {
  const h = highlights.find(e => e.kind === 'lead' && e.side === w && e.quarter >= 4);
  const other = 1-w;
  if (h && h.quarter <= periods.length && h.before[w] <= h.before[other] &&
      h.after[w] > h.after[other] && h.after[other] === h.before[other]) {
    const points = h.after[w] - h.before[w];
    const actor = win.names?.[h.player];
    const when = periodText(h.quarter)+'还剩'+clockText(h.clock);
    const scorer = actor ? `${actor} ${h.steal ? '抢断后' : ''}拿到${points}分，` : '';
    const lead = h.before[w] === h.before[other] ? '领先' : '反超';
    return `${when}，${scorer}${win.name}以${h.after[w]}比${h.after[other]}${lead}，此后再没被追平。`;
  }
  const run = highlights.find(e => e.kind === 'run' && e.from.quarter === e.to.quarter && e.from.quarter >= 3 && e.from.quarter <= 4);
  if (!run || periods.length > 4 || run.from.before[w] - run.from.before[other] >= 15) return '';
  const before = run.from.before, after = run.to.after;
  const period = run.from.quarter === 3 ? '第三节' : '第四节';
  return `${period}，${win.name}连得${run.length}分，把比分从${before[w]}比${before[other]}改写成${after[w]}比${after[other]}。`;
}

// Replay the verified closing window from the first one- or two-possession game.
// A final box score alone cannot establish who carried a late comeback.
function lateScorer(plays, win, w, period) {
  const at = plays.findIndex(p => Math.abs(p.before[0] - p.before[1]) <= 5);
  if (at < 0) return '';
  const start = plays[at], score = [...start.before], totals = new Map();
  for (const p of plays.slice(at)) {
    if (p.before.some((n,i) => n !== score[i])) return '';
    score[p.side] += p.points;
    if (p.after.some((n,i) => n !== score[i])) return '';
    if (p.side === w && p.points) totals.set(p.player, (totals.get(p.player) || 0) + p.points);
  }
  const total = score[w] - start.before[w];
  for (const [id, points] of totals) {
    if (points < 7 || points * 2 < total) continue;
    const [a,b] = [start.before[w],start.before[1-w]];
    const state = a === b ? a+'平' : a+'比'+b+(a > b ? '领先' : '落后');
    return periodText(period)+'还剩'+clockText(start.clock)+'，'+win.name+state+'。此后'+win.name+'的'+total+'分里，'+win.names[id]+'独得'+points+'分。';
  }
  return '';
}

// Use eFG% only for field goals. When a team shoots worse but creates extra
// attempts, pair the reversal with a measured rebounding or turnover edge.
function shootingEdge(win, lose) {
  if (![win,lose].every(t => [t.fgm,t.fga,t.threes].every(Number.isInteger) &&
      t.fga > 0 && t.fgm <= t.fga && t.threes >= 0 && t.threes <= t.fgm)) return '';
  if (lose.threes - win.threes >= 3 && [win.paint,lose.paint].every(Number.isInteger) && win.paint-lose.paint >= 12) {
    return win.name+'比'+lose.name+'少进'+(lose.threes-win.threes)+'记三分，却在禁区以'+win.paint+'比'+lose.paint+'占优。';
  }
  if (Number.isInteger(lose.tov) && Number.isInteger(win.tov) && lose.tov-win.tov >= 8 &&
      [win.fastBreak,lose.fastBreak].every(Number.isInteger) && win.fastBreak-lose.fastBreak >= 8) {
    return win.name+'全场仅'+win.tov+'次失误，'+lose.name+'有'+lose.tov+'次。快攻得分上，'+win.name+'也以'+win.fastBreak+'比'+lose.fastBreak+'领先。';
  }
  const effective = t => 100 * (t.fgm + t.threes / 2) / t.fga;
  const a = effective(win), b = effective(lose);
  if (win.fga - lose.fga >= 7 && a < b) {
    const edge = win.oreb != null && lose.oreb != null && win.oreb - lose.oreb >= 5 ?
      '多抢了'+(win.oreb-lose.oreb)+'个前场篮板' :
      win.tov != null && lose.tov != null && lose.tov - win.tov >= 5 ? '少了'+(lose.tov-win.tov)+'次失误' : '';
    if (edge) return win.name+'有效命中率低于'+lose.name+'（'+a.toFixed(1)+'% 对 '+b.toFixed(1)+'%），却'+edge+'，全场多出手'+(win.fga-lose.fga)+'次。';
  }
  if (a-b >= 6 && win.fga <= lose.fga && 2*win.fgm+win.threes > 2*lose.fgm+lose.threes) {
    const attempts = win.fga === lose.fga ? '两队出手次数相同' : win.name+'比'+lose.name+'少出手'+(lose.fga-win.fga)+'次';
    return attempts+'，但'+win.name+'的有效命中率达到'+a.toFixed(1)+'%，'+lose.name+'只有'+b.toFixed(1)+'%。';
  }
  return '';
}

function story({ teams, periods, deficit, highlights = [], closingPlays = [] }) {
  const w = Number(teams[1].score > teams[0].score);
  const win = teams[w], lose = teams[1-w];
  const final = `${win.name}${win.score}比${lose.score}击败${lose.name}。`;
  const facts = [];
  if (deficit) facts.push(`${win.name}最多落后${deficit}分`);
  const valid = periods.length >= 4 && teams.every((t,i) => periods.every(q => Number.isInteger(q[i])) &&
    periods.reduce((sum,q) => sum+q[i],0) === t.score);
  const closing = valid ? closingSequence(closingPlays, teams, w, periods.length) : [];
  const insight = (closing.length && lateScorer(closingPlays, win, w, periods.length)) || shootingEdge(win, lose);
  const overtime = valid && periods.length > 4;
  let turn = '', context = '';
  if (valid) {
    const sum = [0,0];
    periods.forEach((q,i) => {
      sum[0]+=q[0]; sum[1]+=q[1];
      const label = ['首节','第二节','第三节','第四节'][i] || periodText(i+1);
      const margin = sum[w]-sum[1-w];
      const diff = q[w]-q[1-w];
      if (margin) facts.push(label+'结束'+lose.name+(margin>0?'落后':'领先')+Math.abs(margin)+'分');
      facts.push(`${label}${win.name}单节${q[w]}比${q[1-w]}，${diff>=0?'净胜':'净负'}${Math.abs(diff)}分，节末${sum[w]}比${sum[1-w]}，${margin === 0 ? '战平' : (margin>0?'领先':'落后')+Math.abs(margin)+'分'}`);
    });
    const q = periods.at(-1);
    const before = win.score - lose.score - q[w] + q[1-w];
    const half = periods[0][w]+periods[1][w]-periods[0][1-w]-periods[1][1-w];
    if (overtime) turn = `${win.name}在${periodText(periods.length)}打出${q[w]}比${q[1-w]}。`;
    else if (half >= 10 && half - (win.score-lose.score) >= 8) {
      context = `${win.name}半场领先${half}分。`;
      turn = context + (closing.length ? '' : `${lose.name}下半场把分差缩小到${win.score-lose.score}分。`);
    } else if (before <= 0) turn = `${win.name}前三节${before ? '落后'+Math.abs(before)+'分' : '与对手战平'}，末节打出${q[w]}比${q[1-w]}。`;
    else if (half < 0) turn = `${win.name}从半场落后${-half}分到第三节结束领先${before}分。`;
    if (turn) facts.push(turn);
  }

  const leaders = [win,lose].filter(t => t.leader && Number.isFinite(t.points));
  for (const t of leaders) {
    const line = [t.name+'的'+t.leader+'全场得到'+t.points+'分'];
    if (Number.isFinite(t.reb)) line.push(t.reb+'篮板');
    if (Number.isFinite(t.ast)) line.push(t.ast+'助攻');
    if (t.attempts) line.push('投篮'+t.attempts+'投'+t.made+'中');
    if (t.blocks >= 3) line.push(t.blocks+'次盖帽');
    if (t.steals >= 3) line.push(t.steals+'次抢断');
    if (t.ast >= 7 && Number.isInteger(t.errors)) line.push(t.errors+'次失误');
    if (t.tpm && t.tpa >= t.tpm) line.push(`三分${t.tpa}投${t.tpm}中，投进${t.tpm}记三分`);
    facts.push(line.join('，'));
  }
  const duel = leaders.map(t => `${t.name}的${t.leader}${t.tpm >= 5 ? '投进'+t.tpm+'记三分，' : ''}拿下${t.points}分`).join('，');
  const sequence = closing.map((p,i) => p.time === closing[i-1]?.time ? p.line.split('，').slice(1).join('，') : p.line);
  const moment = closing.length ? periodText(periods.length)+sequence.join('。')+'。' :
    valid ? gameMoment(highlights, w, win, periods) : '';
  if (closing.length) facts.push(periodText(periods.length)+'按时间先后', ...closing.map(p => p.fact));
  else if (moment) facts.push(moment);
  if (leaders.length === 2 && leaders.every(t => t.points >= 40)) context = duel+'。';
  const detail = closing.length ? context + moment :
    (moment || turn) + (duel ? duel+'。' : '');
  return { final, facts, moment, closing, leaders, insight, fallback: insight + detail+(detail ? '最终，' : '')+final, overtime };
}

function checkedRecap(raw, { facts, closing, leaders, overtime, moment }) {
  const actors = new Set([...leaders.map(t => t.leader), ...closing.flatMap(p => [p.name,p.pass])].filter(Boolean));
  const used = new Map();
  const body = raw.replaceAll('；','。').replace(/【([^|】]+)\|([一-龥·]{1,12})】/g, (tag, name, zh) => {
    if (!actors.has(name) || (used.has(name) && used.get(name) !== zh)) return tag;
    used.set(name,zh);
    return zh;
  });
  if (!/[。！]$/.test(body) || body.length > 135 || !supported(body, facts) ||
      /【|】|[a-zA-Z]|除了得分|提供了支持|做出了贡献|多次助攻|\d+:\d+|击败|战胜|险胜|绝平|连得|单看|只算|多拿|合计|分差来自|算进去|净胜|净负|吹罚|犯规|暂停/.test(body) ||
      overtime !== (closing.length ? body : moment + body).includes('加时') || (actors.size && !used.size)) return '';
  const scores = body.match(/\d+比\d+/g) || [];
  if (scores.some(score => !facts.some(f => f.match(/\d+比\d+/g)?.includes(score)))) return '';
  for (const [claim] of body.matchAll(/(?:领先|落后|追到只差|只差)\d+分|\d+投\d+中|\d+记三分|\d+平|\d+英尺/g)) {
    if (!facts.some(f => f.includes(claim.replace(/追到只差|只差/, '落后')))) return '';
  }
  if (closing.length) {
    const tie = closing.findLast(p => p.gap === 0 && p.action.endsWith('命中'));
    const anchors = [tie || closing[0], closing.at(-1)];
    if (!anchors.every(p => body.includes(p.time) && used.has(p.name))) return '';
  }
  for (const t of leaders) {
    const alias = used.get(t.leader);
    if (!alias) continue;
    for (const [,points] of body.matchAll(new RegExp(alias+'(?:全场)?(?:拿下|砍下|得到|贡献|拿到|独得|攻下)([0-9]+)分','g'))) {
      if (Number(points) !== t.points) return '';
    }
  }
  for (const sentence of body.split(/[。！]/)) {
    for (const [,n,k] of sentence.matchAll(/(\d+)次?(失误|盖帽|抢断|助攻)/g)) {
      const stat = {失误:'errors',盖帽:'blocks',抢断:'steals',助攻:'ast'}[k];
      if (!leaders.some(t => used.has(t.leader) && sentence.includes(used.get(t.leader)) && t[stat] === Number(n))) return '';
    }
  }
  if (body.replace(/\d+次?失误/g, '').includes('失误')) return '';
  if (!closing.length && /还剩|追平|扳平|罚中|两罚|抛投|扣篮|跳投|上篮|后仰|罚球/.test(body)) return '';
  for (const sentence of body.split(/[。！]/)) {
    const at = [...sentence.matchAll(/(?:\d+分)?\d+(?:\.\d+)?秒/g)].map(m => m[0]);
    if (!closing.length) continue;
    const relevant = at.length ? closing.filter(p => at.includes(p.time)) : closing;
    // A final margin isn't evidence of how close it was before the shot.
    for (const [,n] of sentence.matchAll(/(?:只差|仅差|还差|分差缩到|分差缩小到)(\d+)分/g)) {
      if (closing.length && !relevant.some(p => p.gap === -Number(n))) return '';
    }
    for (const time of at) {
      if (!relevant.some(p => p.time === time && used.has(p.name) && sentence.includes(used.get(p.name)))) return '';
    }
    for (const [move] of sentence.matchAll(/抢断|上篮|后仰|抛投|跳投|扣篮|两罚全中|不中|三分命中|防守篮板/g)) {
      if (!relevant.some(p => p.action.includes(move) && used.has(p.name) && sentence.includes(used.get(p.name)))) return '';
    }
  }
  return body;
}

async function summary(game) {
  const draft = story(game);
  const {final, facts, closing, fallback} = draft;
  if (ai.apiKey && facts.length) {
    try {
      const raw = await write([
        '你是中文篮球编辑。读者面前已经有比分和分节表。写2到3句有现场感的赛后短稿，65到115字，直接交正文。系统另附终场句。',
        draft.insight ? '系统已核实并在开头写好这段分析：“'+draft.insight+'” 不要重复。接下去写比赛转折或双方回应，严禁把全场效率直接归因于某一节。' : '',
        closing.length ? '把最后几球写成一次交锋。若胜方前三节落后，先交代胜方前三节落后多少、末节打出多少比多少。交代谁在何时做了什么，对手如何回应。保留首尾两个动作和对应倒计时，有追平一球务必写出倒计时。照抄秒数，仅一个动作就写一个。若有扳平或反超机会，点明那一球的意义。' :
          '没有核实的最后几球。优先写决定走势的转折，如哪节建立优势、对手反扑到什么程度，再联系一位球员全场得分之外的贡献。写胜方球员姓名和具体数字，如几次出手得到多少分、几助攻几失误或几次盖帽。球员姓名和数据写在同一句。拒绝泛泛的串联、提供支持。不要把两队得分王并列报数。不能编造回合、时刻或动作。',
        '选一条主线。若对手几秒内追平，写清原本差几分、怎么抹平、谁又回应。若有人错过扳平机会，写当时差几分，切勿套用终场分差。避免每句都以还剩几秒开头。',
        '若双方各有人至少40分，或半场领先两位数险些被追上，用一句话点出背景。其他情况直接切入关键回合。加时要说加时。',
        '球员每次出现都必须写成【英文原名|常用中文简称】，竖线用半角。写中文队名。不列技术统计，不做得分加减法，不写按节流水账或感叹。',
        '只用下列事实，保留原数字与比分顺序，数字和单位间不空格。全场数据不能当成单节数据。不得补写战术、防守、心理、绝杀、压哨、纪录、罚球原因、胜负定论。不要标题、换行和终场句。',
        !closing.length && draft.moment ? '只输出胜方核心球员的全场表现和具体数字，严禁复述得分潮、分节、时间和比分。' : '',
        final, ...(!closing.length && draft.moment.includes('连得') ? facts.filter(f => f.includes('全场得到')) : facts)
      ].join('\n'), 640);
      const body = checkedRecap(raw, draft);
      if (body) {
        let opening = draft.insight;
        for (const [,name,zh] of raw.matchAll(/【([^|】]+)\|([一-龥·]{1,12})】/g)) opening = opening.replaceAll(name,zh);
        return { summary: opening + (closing.length ? '' : draft.moment) + body + '最终，' + final, source: 'ai' };
      }
    } catch (e) {
      logger.warn({ component: 'recap', reason: e.status || e.name }, 'Using statistical recap');
    }
  }
  return { summary: fallback, source: 'stats' };
}

async function savedSummary(id, game) {
  if (game.revision) return game.revision;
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
