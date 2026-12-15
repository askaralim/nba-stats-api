import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const editor = require('../../services/swishEditorial');
const ai = require('../../services/openaiService');
const cache = require('../../services/responseCache');
const db = require('../../config/db');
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
  vi.restoreAllMocks();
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

it('shows why 41 makes each still produced a ten-point gap, including before archival', async () => {
  const sides = game.teams.map((t,i) => ({ nameZhCN:t.name, score:t.score, abbreviation:['GS','CLE'][i],
    periods:game.periods.map((q,j) => ({period:j+1,score:q[i]})) }));
  const box = {teamStatistics:{
    team1:{teamAbbreviation:'CLE',fieldGoals:'41-86',threePointers:'10-41',freeThrows:'14-22'},
    team2:{teamAbbreviation:'GS',fieldGoals:'41-76',threePointers:'15-36',freeThrows:'19-26'}
  }};
  const input = editor.fromBox({awayTeam:sides[0],homeTeam:sides[1]},box);
  const request = reply('勇士少出手10次，却和骑士同样投进41球。差别在这5记额外的三分，以及罚球线上多中的5个球。');
  const recap = await editor.summary(input);
  expect(recap.source).toBe('ai');
  expect(JSON.parse(request.mock.calls[0][1].body).messages[0].content).toContain('罚球也多中5个');
  expect(editor.story(input).fallback).toContain('同样投进41球');
  input.teams[0].free = 21;
  expect(editor.story(input).fallback).not.toContain('同样投进41球');
});

it('credits a verified lead change to the actual scorer, never the top scorer by default', async () => {
  const dbQuery = vi.spyOn(db,'query');
  const rows = [
    {name:'LA Clippers',pts:106,player:'A. Example',points:26,reb:6,ast:4,fgm:40,tpm:12,ftm:14,
      periods:[[36,15],[26,29],[15,26],[20,27],[9,14]], highlights:[{
        kind:'lead',quarter:5,clock:'0:24.1',side:1,player:'21',steal:'13',before:[105,104],after:[105,106]
      }]},
    {name:'San Antonio Spurs',pts:111,player:'B. Example',points:46,reb:15,ast:8,fgm:42,tpm:8,ftm:19,
      names:{21:'C. Example'}}
  ];
  dbQuery.mockResolvedValue({rows});
  rows[0].event_quality = 'verified';
  const request = reply('马刺三分比快船少进4记，两分球却多拿12分。');
  const verified = await editor.summary(await editor.collectedGame('42'));
  expect(verified.source).toBe('ai');
  expect(verified.summary).toContain('加时赛还剩24.1秒，C. Example 抢断后拿到2分，马刺以106比105反超');
  expect(verified.summary).toContain('马刺111比106击败快船');
  expect(JSON.parse(request.mock.calls[0][1].body).messages[0].content).toContain('C. Example');
  rows[0].event_quality = 'reconstructed';
  const corrected = editor.story(await editor.collectedGame('42'));
  expect(corrected.moment).toEqual('');
  expect(corrected.fallback).toContain('加时赛打出14比9');
});

it('keeps the winner first in a verified scoring run and drops unsupported score combinations', async () => {
  const match = {...game, highlights:[{kind:'run',length:11,
    from:{quarter:3,before:[53,60]},to:{quarter:3,after:[64,60]}}]};
  expect(editor.story(match).moment).toContain('勇士连得11分，把比分从53比60改写成64比60');
  reply('勇士第三节打出32比25，把半场落后6分改写为领先2分。');
  expect((await editor.summary(match)).source).toBe('stats');
});

it('rejects shots and assists borrowed from another statistic in the same line', async () => {
  reply('["三分球10投6中，外线拿下15分。","送出8次助攻，只有1次失误。"]');
  const players = [3,4].map(id => ({id,competitionId:5,stats:{
    fieldGoals:'11-18',threePointers:'5-8',points:31,assists:1,turnovers:0,steals:1,blocks:3,rebounds:8
  }}));
  expect((await editor.briefs(players)).map(p => p.insight)).toEqual([undefined,undefined]);
});
