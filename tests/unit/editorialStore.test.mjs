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

function mockDb(records = [], busy = []) {
  const client = {release:vi.fn(),query:vi.fn(async (sql,args) => {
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
  expect(generate).toHaveBeenCalledWith(['game:3']);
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
