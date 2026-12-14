import { it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebServer = require('../../server');
const team = require('../../services/teamService');
const key = 'all_teams_stat_rankings';
const rankings = { avgPoints: [{ teamAbbr: 'sa', rank: 3 }] };

afterEach(async () => {
  await team.rankingsRefresh;
  team.cache.delete(key);
  vi.restoreAllMocks();
});

it('returns team data while one league refresh is pending, then serves its ranks', async () => {
  const app = new WebServer(0).getApp();
  vi.spyOn(team, 'getTeamInfo').mockResolvedValue({ id: '24', displayName: 'San Antonio Spurs', abbreviation: 'SA' });
  vi.spyOn(team, 'getTeamStatistics').mockResolvedValue({
    teamTotals: [{ stats: [{ name: 'avgPoints', displayValue: '115.3' }] }]
  });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const refresh = vi.spyOn(team, 'getAllTeamsStatRankings').mockImplementation(async () => {
    await pending;
    team.cache.set(key, { timestamp: Date.now(), data: rankings });
    return rankings;
  });
  const overview = () => request(app).get('/api/v1/nba/teams/SA').timeout(1500).expect(200);
  try {
    const results = await Promise.all([overview(), overview()]);
    for (const response of results) {
      expect(response.body.data.teamStats.avgPoints).toEqual({ value: '115.3', rank: null });
    }
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await team.rankingsRefresh;
  }
  expect((await overview()).body.data.teamStats.avgPoints.rank).toBe(3);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('keeps recent ranks on refresh failure, but expires stale data at 30 minutes', async () => {
  const refresh = vi.spyOn(team, 'getAllTeamsStatRankings').mockRejectedValue(new Error('unavailable'));
  team.cache.set(key, { timestamp: Date.now() - 11 * 60000, data: rankings });
  expect(team.getCachedStatRankings()).toBe(rankings);
  await team.rankingsRefresh;
  team.cache.set(key, { timestamp: Date.now() - 30 * 60000, data: rankings });
  expect(team.getCachedStatRankings()).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(2);
});
