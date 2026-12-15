const { analyze } = require('./highlights');

const shots = {
  'Turnaround Fade Away Jump Shot': '转身后仰跳投',
  'Fade Away Jump Shot': '后仰跳投',
  'Driving Floating Jump Shot': '突破抛投',
  'Driving Floating Bank Jump Shot': '突破打板抛投',
  'Floating Jump Shot': '抛投',
  'Driving Layup Shot': '突破上篮',
  'Putback Dunk Shot': '补扣',
  'Cutting Dunk Shot': '空切扣篮',
  'Running Alley Oop Dunk Shot': '空接扣篮',
  'Dunk Shot': '扣篮',
  'Layup Shot Putback': '补篮',
  'Tip Shot': '补篮',
};

function describe(p, side, roster, points) {
  const [first, second] = (p.participants || []).map(a => a.athlete?.id);
  if (side < 0 || roster.get(first) !== side) return null;
  const type = p.type?.text;
  const event = { side, player: first };
  if (type === 'Defensive Rebound' || type === 'Offensive Rebound') {
    return { ...event, action: type === 'Defensive Rebound' ? '防守篮板' : '进攻篮板' };
  }
  if (/steals\)/i.test(p.text) && roster.get(second) === 1-side) {
    return { side: 1-side, player: second, action: '抢断' };
  }
  if (!p.shootingPlay) return null;
  const value = p.pointsAttempted;
  if (![1,2,3].includes(value) || (points && value !== points)) return null;
  const result = points ? '命中' : '不中';
  if (value === 1) {
    const match = type?.match(/(\d) of (\d)$/);
    if (match) {
      event.freeThrow = Number(match[1]);
      event.freeThrows = Number(match[2]);
    }
    return { ...event, action: '罚球' + result };
  }
  const distance = p.text?.match(/\b(\d+)-foot\b/);
  if (distance) event.distance = Number(distance[1]);
  if (points && /assists\)/i.test(p.text) && first !== second && roster.get(second) === side) event.assist = second;
  const label = value === 3 ? '三分' : (shots[type] || '两分');
  return { ...event, action: label + result };
}

function extract({ header, boxscore, plays }) {
  const game = header.competitions[0];
  if (game.status.type.state !== 'post' || !plays?.length) return [];
  const teams = ['away','home'].map(side => game.competitors.find(t => t.homeAway === side));
  const sides = teams.map(t => t.team.id);
  const quarter = teams[0].linescores.length;
  const periods = teams[0].linescores.map((_, i) => teams.map(t => Number(t.linescores[i].displayValue)));
  const final = teams.map(t => Number(t.score));
  if (quarter < 4 || sides[0] === sides[1] || final[0] === final[1] ||
      teams.some((t,i) => t.linescores.length !== quarter || periods.reduce((n,p) => n + p[i],0) !== final[i])) return [];

  const players = new Map();
  for (const group of boxscore.players) {
    if (!sides.includes(group.team.id)) return [];
    for (const a of group.statistics[0].athletes) {
      if (a.didNotPlay || !a.athlete?.id) continue;
      if (players.has(a.athlete.id)) return [];
      players.set(a.athlete.id, group.team.id);
    }
  }
  // An earlier score correction is OK if every period reconciles. Replay the
  // entire last period against the feed before trusting any individual clock.
  if (analyze(plays, sides, periods, players).event_quality === 'unverified') return [];
  const roster = new Map([...players].map(([id, team]) => [id, sides.indexOf(team)]));
  const last = new Map();
  for (const p of plays) {
    if (p.period.number !== quarter || last.has(p.id)) continue;
    const clock = p.clock.displayValue;
    const [, minutes = 0, seconds] = clock.match(/^(?:(\d+):)?(\d{1,2}(?:\.\d+)?)$/);
    const time = Number(minutes)*60 + Number(seconds);
    if (Number(seconds) >= 60 || time > (quarter > 4 ? 300 : 720)) return [];
    last.set(p.id, { p, clock, time });
  }
  const rows = [...last.values()].sort((a,b) => b.time-a.time || a.p.sequenceNumber-b.p.sequenceNumber);
  const score = final.map((n,i) => n - periods.at(-1)[i]);
  const result = [];
  for (const { p, clock, time } of rows) {
    const side = sides.indexOf(p.team?.id);
    const before = [...score];
    const points = p.scoringPlay ? p.scoreValue : 0;
    if (points) score[side] += points;
    if (p.awayScore !== score[0] || p.homeScore !== score[1]) return [];
    if (time > 300) continue;
    const event = describe(p, side, roster, points);
    if (points && !event) return [];
    if (event) result.push({ clock, quarter, ...event, before, after: [...score], points });
  }
  return result;
}

function closingPlays(summary) {
  try {
    return extract(summary);
  } catch {
    // Optional play-by-play must never prevent a valid boxscore being stored.
    return [];
  }
}

module.exports = { closingPlays };
