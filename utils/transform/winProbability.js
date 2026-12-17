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
  if (clockPoints.size < 2) return;
  return [...clockPoints.values()].map(entry => entry.point).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
}

module.exports = { winProbability };
