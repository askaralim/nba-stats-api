// Scores are always [away, home]. A play is not necessarily a possession.
function seconds(clock) {
  if (!/^(?:\d+:)?\d{1,2}(?:\.\d+)?$/.test(clock)) return NaN;
  const parts = clock.split(':').map(Number);
  return parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0];
}

function analyze(plays, sides, periods, players) {
  const unavailable = { event_quality: 'unverified', highlights: [] };
  const ids = new Set();
  const events = [];
  for (const p of plays || []) {
    if (!p.id || !p.period || !p.clock) return unavailable;
    if (ids.has(p.id)) continue;
    ids.add(p.id);
    events.push(p);
  }
  events.sort((a, b) => a.period.number - b.period.number ||
    seconds(b.clock.displayValue) - seconds(a.clock.displayValue) ||
    Number(a.sequenceNumber) - Number(b.sequenceNumber));
  const last = events.at(-1);
  const score = [0, 0];
  const totals = periods.map(() => [0, 0]);
  const points = [];
  let corrected = false;
  let steal;
  for (const p of events) {
    const quarter = p.period.number;
    const clock = p.clock.displayValue;
    const time = seconds(clock);
    if (!totals[quarter - 1] || !Number.isFinite(time)) return unavailable;
    const side = sides.indexOf(p.team?.id);
    const [first, second] = (p.participants || []).map(x => x.athlete?.id);
    if (p.scoringPlay) {
      if (side < 0 || ![1, 2, 3].includes(p.scoreValue)) return unavailable;
      const before = [...score];
      score[side] += p.scoreValue;
      totals[quarter - 1][side] += p.scoreValue;
      const shot = { id: p.id, quarter, clock, before, after: [...score], side };
      if (players.get(first) === sides[side]) shot.player = first;
      if (steal && shot.player === steal.player && steal.quarter === quarter &&
          steal.time >= time && steal.time - time <= 5) shot.steal = steal.id;
      points.push(shot);
    }
    // Only connect adjacent events with explicit credit to the same player.
    steal = side >= 0 && /steals\)/i.test(p.text) && players.get(second) === sides[1 - side]
      ? { id: p.id, player: second, quarter, time } : null;
    if (p.awayScore !== score[0] || p.homeScore !== score[1]) corrected = true;
  }
  if (!points.length || last.awayScore !== score[0] || last.homeScore !== score[1] ||
      periods.some((pair, q) => pair.some((n, side) => n !== totals[q][side]))) return unavailable;

  const winner = Number(score[1] > score[0]);
  const margin = pair => pair[winner] - pair[1 - winner];
  const lead = points.findLast(p => margin(p.before) <= 0 && margin(p.after) > 0);
  const preceding = points[points.indexOf(lead) - 1];
  const tie = preceding?.quarter >= 4 && seconds(preceding.clock) <= 300 &&
    margin(preceding.after) === 0 && preceding;
  let run, best;
  for (const p of points) {
    if (p.side !== winner) {
      run = null;
      continue;
    }
    run ||= p;
    const length = margin(p.after) - margin(run.before);
    if (length >= 8 && (!best || length > best.length)) {
      best = { kind: 'run', length, from: run, to: p };
    }
  }
  const deficit = points.reduce((low, p) => margin(p.after) < margin(low.after) ? p : low);
  const picks = [
    lead?.quarter >= 4 && { kind: 'lead', ...lead },
    tie && { kind: 'tie', ...tie },
    margin(deficit.after) <= -10 && { kind: 'deficit', ...deficit },
    best
  ].filter(Boolean).slice(0, 3);
  return { event_quality: corrected ? 'reconstructed' : 'verified', highlights: picks };
}

module.exports = { analyze };
