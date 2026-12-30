import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const db = require('../../config/db');
const editor = require('../../services/swishEditorial');
const store = require('../../services/editorialStore');
const ai = require('../../services/openaiService');
const originalKey = ai.apiKey;
const saved_at = new Date('2026-12-14T04:00:00Z');
const game = { teams:[{name:'勇士',score:116},{name:'骑士',score:106}], periods:[] };

function mockDb(records = [], busy = [], context = []) {
  const client = {release:vi.fn(),query:vi.fn(async (sql,args) => {
    if (sql.includes('recent.previous')) return { rows: context };
    if (sql.startsWith('SELECT content_key')) return { rows: records.filter(r=>args[0].includes(r.content_key)) };
    if (sql.startsWith('SELECT k')) return { rows: args[0].filter(k=>!busy.includes(k)).map(k=>({ k })) };
    if (sql.startsWith('INSERT')) {
      const rows = args[0].map((k,i)=>({ content_key:k,body:args[1][i],saved_at }));
      records.push(...rows);
      return {rows};
    }
  })};
  vi.spyOn(db,'getClient').mockResolvedValue(client);
  return client;
}

afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  ai.apiKey = originalKey;
});

it('commits only new unlocked entries before returning and reads them without another generation', async ()=>{
  const client = mockDb([{content_key:'game:1',body:'saved',saved_at}],['game:2']);
  const generate = vi.fn().mockResolvedValue([{key:'game:3',body:'new'}]);
  const result = await store.loadOrGenerate(['game:1','game:2','game:3'],'model',generate);
  expect(generate).toHaveBeenCalledWith(['game:3'], client);
  expect(client.query).toHaveBeenLastCalledWith('COMMIT');
  expect(client.release).toHaveBeenCalledOnce();
  expect(result.get('game:3').body).toBe('new');
  expect(await editor.savedSummary('3',game)).toEqual({summary:'new',source:'ai',generatedAt:saved_at.toISOString()});
  expect(generate).toHaveBeenCalledOnce();
});

it('reuses each player line by game even if ranks change or the AI key is absent', async ()=>{
  vi.stubEnv('SWISH_RDS_FINALS','true');
  ai.apiKey = '';
  mockDb([{content_key:'brief:77:12',body:'已保存',saved_at}]);
  const rows = await editor.briefs([{competitionId:78,id:12},{competitionId:77,id:12}]);
  expect(rows.map(r=>r.insight)).toEqual([undefined,'已保存']);
});

it('skips paid generation when the read fails and never writes a statistical fallback', async ()=>{
  const client = mockDb();
  ai.apiKey = 'mock';
  const fetch = vi.fn();
  vi.stubGlobal('fetch',fetch);
  client.query.mockRejectedValueOnce(new Error('offline'));
  expect((await editor.savedSummary('4',game)).source).toBe('stats');
  expect(fetch).not.toHaveBeenCalled();
  expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
  ai.apiKey = '';
  expect((await editor.savedSummary('4',game)).source).toBe('stats');
  expect(client.query.mock.calls.some(([sql])=>sql.startsWith('INSERT'))).toBe(false);
});

it('only enriches unsaved rows and never persists an unsupported contextual comparison', async ()=>{
  vi.stubEnv('SWISH_RDS_FINALS','true');
  ai.apiKey = 'mock';
  const context = ['2','3'].map(player_id => ({player_id,game_id:'9',pts:36,reb:6,ast:9,
    fgm:12,tpm:7,fga:19,fta:6,team_pts:114,team_fga:90,team_fta:20,previous:[20,22,17,19,23]}));
  const records = [{content_key:'brief:9:1',body:'已存',saved_at}];
  const client = mockDb(records,[],context);
  const fetch = vi.fn().mockResolvedValue({ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{
    content:'["此前5次出场场均20.2分，本场36分，比此前场均多15.8分，真实命中率83.2%。","此前5次出场场均36分，本场只拿到9分。"]'
  }}]})});
  vi.stubGlobal('fetch',fetch);
  const rows = [1,2,3].map(id => ({competitionId:9,id,stats:{points:36,rebounds:6,assists:9,
    threePointers:'7-10',fieldGoals:'12-19',freeThrows:'5-6',steals:1,blocks:2,turnovers:1}}));
  const result = await editor.briefs(rows);
  expect(result[0].insight).toBe('已存');
  expect(result[1].insight).toContain('此前5次出场场均20.2分');
  expect(result[2].insight).toContain('此前5次出场场均20.2分，本场36分，比此前场均多15.8分');
  expect(records.map(r=>r.content_key)).toEqual(['brief:9:1','brief:9:2']);
  const [sql,args] = client.query.mock.calls.find(([query])=>query.includes('recent.previous'));
  expect(sql).toContain('prev.start_at < g.start_at');
  expect(args).toEqual([[9,9],[2,3]]);
  const prompt = JSON.parse(fetch.mock.calls[0][1].body).messages[0].content;
  expect(prompt).toContain('承担全队21.1%的投篮出手，拿下全队31.6%的得分');
  await editor.briefs(rows.slice(0,2));
  expect(fetch).toHaveBeenCalledTimes(1);
});
