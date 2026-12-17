// Compact game snapshot and v1 wire format:
// [period, seconds remaining, home probability (0..1), away score, home score].
function winProbability({ header, plays, winprobability }) {
  const state = header?.competitions?.[0]?.status?.type?.state;
  if (!['in', 'post'].includes(state) || !Array.isArray(plays) || !Array.isArray(winprobability)) return;

  // ESPN can omit individual probabilities, so array indices are not event ids.
  const byId = new Map();
  for (const entry of winprobability) {
    const p = entry?.homeWinPercentage;
    if (entry?.playId != null && Number.isFinite(p) && p >= 0 && p <= 1) {
      byId.set(String(entry.playId), p);
    }
  }
  const clockPoints = new Map();
  for (const play of plays) {
    const probability = byId.get(String(play?.id));
    if (probability == null) continue;
    const period = play.period?.number;
    const { awayScore, homeScore } = play;
    if (!Number.isInteger(period) || period < 1 ||
        ![awayScore, homeScore].every(n => Number.isInteger(n) && n >= 0)) continue;
    const clock = /^(?:(\d{1,2}):)?([0-5]?\d(?:\.\d+)?)$/.exec(play.clock?.displayValue);
    if (!clock) continue;
    const seconds = Number(clock[1] || 0) * 60 + Number(clock[2]);
    if (seconds > (period <= 4 ? 720 : 300)) continue;

    // Fouls, timeouts and free throws can share a clock. Keep the last update.
    const key = period + ':' + seconds;
    const sequence = Number(play.sequenceNumber) || 0;
    if (clockPoints.get(key)?.sequence > sequence) continue;
    clockPoints.set(key, { sequence, point: [period, seconds, probability, awayScore, homeScore] });
  }
  const ordered = [...clockPoints.values()].sort((a, b) =>
    a.point[0] - b.point[0] || b.point[1] - a.point[1]);
  const points = [];
  let lastSequence = 0;
  for (const { point, sequence } of ordered) {
    const prev = points.at(-1);
    // A clock reset can leave an older play after the corrected play. A newer
    // scoring correction or a late entry alone is still valid.
    if (prev?.[0] === point[0] && sequence > 0 && sequence < lastSequence &&
        (point[3] < prev[3] || point[4] < prev[4])) continue;
    points.push(point);
    lastSequence = sequence;
  }
  if (points.length >= 2) return points;
}

module.exports = { winProbability };
