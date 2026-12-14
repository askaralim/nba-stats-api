import { it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const nba = require('../../services/nbaService');

const event = (state, minutes = 60) => ({
  date: new Date(Date.now() + minutes * 60000).toISOString(),
  competitions: [{ status: { type: { state } } }]
});

afterEach(() => {
  nba.cache.delete('scoreboard_20261214');
  vi.unstubAllGlobals();
});

it.each([
  ['live', [event('in')], 5000],
  ['near tip', [event('pre', 2)], 5000],
  ['unknown', [{}], 5000],
  ['mixed live', [event('post'), event('in')], 5000],
  ['upcoming', [event('pre')], 60000],
  ['all final', [event('post'), event('post')], 300000]
])('respects the %s scoreboard freshness window', async (_, events, ttl) => {
  const fresh = { events: [] };
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => fresh });
  vi.stubGlobal('fetch', fetch);
  const data = { events };
  const entry = { timestamp: Date.now() - ttl + 1000, data };
  nba.cache.set('scoreboard_20261214', entry);
  expect(await nba.getScoreboard('20261214')).toBe(data);
  expect(fetch).not.toHaveBeenCalled();
  entry.timestamp -= 1100;
  expect(await nba.getScoreboard('20261214')).toBe(fresh);
  expect(fetch).toHaveBeenCalledTimes(1);
});
