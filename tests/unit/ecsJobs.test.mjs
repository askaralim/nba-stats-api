import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const db = require('../../config/db');
const nba = require('../../services/nbaService');
const transform = require('../../utils/gameTransformer');
const push = require('../../services/pushNotificationService');
const news = require('../../services/newsIngestionService');
const configured = db.isConfigured;

afterEach(() => {
  db.isConfigured = configured;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('ingests an ESPN summary with a stable source ID and original URL', async () => {
  vi.stubEnv('NEWS_SOURCE', 'espn');
  db.isConfigured = true;
  const query = vi.fn().mockResolvedValue({ rowCount: 1 });
  vi.spyOn(db, 'getClient').mockResolvedValue({ query, release() {} });
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ articles: [
    { id: 42, headline: 'Win', description: 'Final', published: '2026-12-14T07:00Z', links: { web: { href: 'https://www.espn.com/' } } },
    { id: 43, description: '' }
  ] }) }));
  expect(await news.runIngestion({ maxRetries: 1 })).toMatchObject({ inserted: 1 });
  expect(query.mock.calls[0][1].slice(0, 5)).toEqual(['espn_42', 'espn', 'Win', 'Final', 'https://www.espn.com/']);
  expect(query.mock.calls[0][1][10]).toBe('pending');
});

it('does not replay old finals on startup, and stops polling after opt-out', async () => {
  db.isConfigured = false;
  vi.stubEnv('DISABLE_PUSH_CRON', 'false');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T06:00:00Z'));
  const board = vi.spyOn(nba, 'getScoreboard').mockResolvedValue({});
  const game = { gameId: '99', gameStatus: 3, period: 4 };
  vi.spyOn(transform, 'transformScoreboard').mockReturnValue({ games: [game] });
  const details = vi.spyOn(nba, 'getGameDetails')
    .mockResolvedValueOnce({ summaryData: { boxscore: {}, header: { competitions: [{ status: { type: { state: 'in' } } }] } } })
    .mockResolvedValue({ summaryData: { boxscore: {}, header: { competitions: [{ status: { type: { state: 'post' } } }] } } });
  vi.spyOn(transform, 'transformBoxscore').mockReturnValue({ teams: [{ starters: [{ name: 'Example', gis: 55 }] }] });
  const post = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', post);
  const token = 'ExponentPushToken[not-a-real-device]';
  await push.registerToken(token, 'ios');
  await push.runScheduledChecks();
  expect(board).toHaveBeenCalledWith('20261213');
  expect(details).not.toHaveBeenCalled();
  game.gameStatus = 2;
  await push.runScheduledChecks();
  game.gameStatus = 3;
  await push.runScheduledChecks();
  expect(post).not.toHaveBeenCalled();
  await push.runScheduledChecks();
  await push.runScheduledChecks();
  expect(post).toHaveBeenCalledTimes(1);
  await push.unregisterToken(token);
  await push.runScheduledChecks();
  expect(board).toHaveBeenCalledTimes(5);
});
