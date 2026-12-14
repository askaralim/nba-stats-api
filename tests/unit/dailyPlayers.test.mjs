import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const nba = require('../../services/nbaService.js');
const transformer = require('../../utils/gameTransformer.js');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  nba.cache.clear();
});

it('shares the boxscore but keeps legacy insights and the five-player cutoff out of the full board', async () => {
  vi.spyOn(nba, 'getScoreboard').mockResolvedValue({ events: [{ id: '42' }] });
  vi.spyOn(nba, '_getEventGameStatus').mockReturnValue(3);
  const details = vi.spyOn(nba, 'getGameDetails').mockResolvedValue({ summaryData: { boxscore: {} } });
  const starters = Array.from({ length: 12 }, (_, i) => ({
    athleteId: String(i), name: 'Player ' + i, gis: i, didNotPlay: i === 11
  }));
  vi.spyOn(transformer, 'transformBoxscore').mockReturnValue({ teams: [{ name: 'Warriors', starters }] });
  const legacy = await nba.getTodayTopPerformersByGIS('20261212');
  expect(legacy.performers.map(p => p.gis)).toEqual([10, 9, 8, 7, 6]);
  legacy.performers[0].insight = 'legacy';
  const full = await nba.getTodayTopPerformersByGIS('20261212', true);
  expect(full.performers).toHaveLength(11);
  expect(full.performers[0].insight).toBeUndefined();
  expect(full.performers.at(-1).gis).toBe(0);
  expect(details).toHaveBeenCalledTimes(1);
});

it('uses RDS for synced finals and still loads games not yet collected', async () => {
  vi.stubEnv('SWISH_RDS_FINALS', 'true');
  const db = require('../../config/db');
  vi.spyOn(db, 'query').mockResolvedValue({ rows: [
    { id: '10', competitionId: '42', gis: 55, team: 'Portland Trail Blazers', pts: 20 }
  ] });
  vi.spyOn(nba, 'getScoreboard').mockResolvedValue({ events: [{ id: '42' }, { id: '43' }] });
  vi.spyOn(nba, '_getEventGameStatus').mockReturnValue(3);
  const details = vi.spyOn(nba, 'getGameDetails').mockResolvedValue({ summaryData: { boxscore: {} } });
  vi.spyOn(transformer, 'transformBoxscore').mockReturnValue({ teams: [
    { name: 'Warriors', bench: [{ athleteId: '20', gis: 60 }] }
  ] });
  const result = await nba.getTodayTopPerformersByGIS('20261212', true);
  expect(details).toHaveBeenCalledTimes(1);
  expect(details).toHaveBeenCalledWith('43');
  expect(result.performers.map(p => p.teamNameZhCN)).toEqual(['勇士', '开拓者']);
});
