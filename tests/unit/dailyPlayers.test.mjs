import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const nba = require('../../services/nbaService.js');
const transformer = require('../../utils/gameTransformer.js');

afterEach(() => {
  vi.restoreAllMocks();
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
