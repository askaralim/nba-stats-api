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
  expect(facts).not.toContain('多拿');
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

it('uses players and shooting context even before the finals import', async () => {
  const sides = game.teams.map((t,i) => ({ nameZhCN:t.name, score:t.score, abbreviation:['GS','CLE'][i],
    periods:game.periods.map((q,j) => ({period:j+1,score:q[i]})) }));
  const input = editor.fromBox({awayTeam:sides[0],homeTeam:sides[1]}, {teams:[{homeAway:'away',
    starters:[{name:'S. Curry',athleteId:'30',stats:{points:'40',threePointers:'8-14'}}]}]});
  const request = reply('【S. Curry|库里】投进8记三分，拿下40分。勇士半场落后6分，第三节结束已领先2分。');
  const recap = await editor.summary(input);
  expect(recap.source).toBe('ai');
  expect(recap.summary).toContain('库里投进8记三分');
  expect(JSON.parse(request.mock.calls[0][1].body).messages[0].content).toContain('三分14投8中');
  expect(editor.story(input).fallback).toContain('S. Curry投进8记三分');
  reply('勇士靠两分球多拿12分，单看三分球和罚球，骑士多拿2分。');
  expect((await editor.summary(input)).source).toBe('stats');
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
  rows[1].reb = 15;
  rows[1].ast = 8;
  rows[0].event_quality = 'verified';
  const request = reply('【B. Example|乙】全场得到46分，另有15篮板和8助攻。');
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

const finish = {
  teams: [{ name:'篮网', score:108, names:{ r:'Julius Randle', d:'Egor Demin' } },
    { name:'活塞', score:106, names:{ j:'Daniss Jenkins' } }],
  periods:[[22,28],[30,24],[25,29],[31,25]],
  closingPlays:[
    {clock:'1.8',quarter:4,player:'j',side:1,before:[106,103],after:[106,106],points:3,action:'三分命中'},
    {clock:'0.3',quarter:4,player:'r',assist:'d',side:0,before:[106,106],after:[108,106],points:2,action:'转身后仰跳投命中'}
  ]
};

it('keeps the tying three and the answer together, even without an AI key', async () => {
  const body = '还剩1.8秒，【Daniss Jenkins|詹金斯】投进三分，追成106平。还剩0.3秒，【Julius Randle|兰德尔】接【Egor Demin|杰明】传球，转身后仰跳投命中。';
  reply(body);
  const accepted = await editor.summary(finish);
  expect(accepted.source).toBe('ai');
  expect(accepted.summary).toContain('兰德尔接杰明传球');
  for (const wrong of [body.replace('0.3秒','1.8秒'),body.replace('Julius Randle','Other Player'),
    body.replace('跳投','扣篮'),body.replace('还剩0.3秒','压哨'),body.replace('106平','103平')]) {
    reply(wrong);
    expect((await editor.summary(finish)).source).toBe('stats');
  }
  ai.apiKey = '';
  expect((await editor.summary(finish)).summary).toContain('追成106平。还剩0.3秒，Julius Randle接Egor Demin传球转身后仰跳投命中');
  const changed = { ...finish, closingPlays: [finish.closingPlays[0]] };
  expect(editor.story(changed).closing).toHaveLength(0);
});

it('records the missed chance to tie, the rebound and the two free throws, not an early run', async () => {
  const input = {
    teams:[{ name:'森林狼',score:119,names:{b:'Ball',m:'McDaniels'} },{ name:'爵士',score:115,names:{l:'Markkanen'} }],
    periods:[[35,23],[26,19],[27,37],[31,36]],
    highlights:[{kind:'run',length:10,from:{quarter:1,before:[0,0]},to:{quarter:1,after:[10,0]}}],
    closingPlays:[
      {clock:'5.1',quarter:4,player:'l',side:1,before:[117,115],after:[117,115],points:0,action:'突破抛投不中'},
      {clock:'5.1',quarter:4,player:'m',side:0,before:[117,115],after:[117,115],points:0,action:'防守篮板'},
      {clock:'4.3',quarter:4,player:'b',side:0,before:[117,115],after:[118,115],points:1,action:'罚球命中',freeThrow:1,freeThrows:2},
      {clock:'4.3',quarter:4,player:'b',side:0,before:[118,115],after:[119,115],points:1,action:'罚球命中',freeThrow:2,freeThrows:2}
    ]
  };
  const draft = editor.story(input);
  const recap = '森林狼半场领先19分。还剩5.1秒，爵士只差2分，【Markkanen|马尔卡宁】突破抛投不中；还剩4.3秒，【Ball|鲍尔】两罚全中。';
  reply(recap);
  expect((await editor.summary(input)).source).toBe('ai');
  reply(recap.replace('只差2分','只差4分'));
  expect((await editor.summary(input)).source).toBe('stats');
  expect(draft.fallback).toContain('半场领先19分');
  expect(draft.fallback).toContain('Markkanen突破抛投不中。McDaniels抢下防守篮板');
  expect(draft.fallback).toContain('Ball两罚全中');
  expect(draft.fallback).not.toContain('连得');
});

it('reads a reviewed revision only for the matching final score without another model call', async () => {
  const rows = ['Brooklyn Nets','Detroit Pistons'].map((name,i) => ({name,pts:i?106:108,periods:finish.periods,
    revision:{summary:'审核稿',score:[108,106]},revised_at:new Date(),highlights:[],closing:finish.closingPlays}));
  vi.spyOn(db,'query').mockResolvedValue({rows});
  const fetch = reply('不应生成');
  const saved = await editor.savedSummary('42',await editor.collectedGame('42'));
  expect(saved).toMatchObject({source:'ai',summary:'审核稿'});
  expect(fetch).not.toHaveBeenCalled();
  rows[0].revision.score[0] = 109;
  expect((await editor.collectedGame('42')).revision).toBeNull();
});
