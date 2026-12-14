import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const editor = require('../../services/swishEditorial');
const ai = require('../../services/openaiService');
const cache = require('../../services/responseCache');
const key = ai.apiKey;
const game = {
  teams: [{ name: '勇士', score: 116, threes: 15 }, { name: '骑士', score: 106, threes: 10 }],
  periods: [[23,31],[28,26],[32,24],[33,25]], deficit: 13
};

function reply(content) {
  ai.apiKey = 'mock';
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    choices: [{ finish_reason: 'stop', message: { content } }]
  }) });
  vi.stubGlobal('fetch', request);
  return request;
}

afterEach(() => {
  ai.apiKey = key;
  vi.unstubAllGlobals();
  cache.clear();
});

it('anchors the score and identifies the third-quarter swing', async () => {
  const facts = editor.story(game).facts.join(' ');
  expect(facts).toContain('节末51比57，落后6分');
  expect(facts).toContain('节末83比81，领先2分');
  expect(facts).toContain('多进5记三分');
  reply('勇士第三节打出32比24，把半场落后6分改写为领先2分。');
  const result = await editor.summary(game);
  expect(result.source).toBe('ai');
  expect(result.summary).toMatch(/勇士116比106击败骑士。$/);
});

it('drops ungrounded numbers, invented turnover claims and inconsistent periods', async () => {
  for (const text of ['勇士失误比骑士少6次，赢了10分。','勇士一度落后99分，单节拿下32分。']) {
    reply(text);
    expect((await editor.summary(game)).source).toBe('stats');
  }
  expect(editor.story({...game, periods: game.periods.slice(1)}).facts.join()).not.toContain('节末');
});

it('keeps overtime and the home winner even without model access', async () => {
  ai.apiKey = '';
  const result = await editor.summary({
    teams: [{name:'快船',score:106},{name:'马刺',score:111}],
    periods: [[36,15],[26,29],[15,26],[20,27],[9,14]]
  });
  expect(result.summary).toContain('加时赛打出14比9');
  expect(result.summary).toContain('马刺111比106击败快船');
});

it('batches and coalesces notes without leaking numbers or mutating the ranking', async () => {
  const players = [1,2].map(id => ({ id, competitionId: 42, stats: {
    fieldGoals:'11-18', threePointers:'5-8', points:31, assists:id, turnovers:0, steals:0, blocks:0, rebounds:4
  }}));
  const request = reply('["三分球8投5中，两分球10投6中。","送出99次助攻，失误0次。"]');
  await Promise.all([editor.briefs(players),editor.briefs(players)]);
  const result = await editor.briefs(players);
  expect(request).toHaveBeenCalledTimes(1);
  expect(result[0].insight).toContain('10投6中');
  expect(result[1].insight).toBeUndefined();
  expect(players[0].insight).toBeUndefined();
});

it('falls back on gateway errors and rejects the wrong shooting split', async () => {
  const request = reply('["三分球5投8中，得到15分。"]');
  const players = [{id:1,competitionId:1,stats:{fieldGoals:'11-18',threePointers:'5-8',points:31}}];
  expect((await editor.briefs(players))[0].insight).toBeUndefined();
  request.mockResolvedValue({ ok: false, status: 402 });
  expect((await editor.summary(game)).summary).toContain('半场落后6分到第三节结束领先2分');
});
