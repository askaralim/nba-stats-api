import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const editor = require('../../services/swishEditorial');
const ai = require('../../services/openaiService');
const key = ai.apiKey;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  ai.apiKey = key;
});

it('computes true and effective shooting independently and rejects recycled or swapped claims', async () => {
  vi.stubEnv('SWISH_RDS_FINALS','false');
  ai.apiKey = 'mock';
  const notes = [
    '29次出手拿到39分，真实命中率60%，还送出10次助攻，0次失误。',
    '29次出手拿到39分，真实命中率53.4%。',
    '29次出手拿到39分，有效命中率60%。',
    '全队39个运动战进球里，有23个由他投进或助攻。',
    '三分8投5中，有效命中率53.4%，外线拉高了整体投篮效率。'
  ];
  const fetch = vi.fn().mockResolvedValue({ok:true,json:async()=>({choices:[
    {finish_reason:'stop',message:{content:JSON.stringify(notes)}}
  ]})});
  vi.stubGlobal('fetch',fetch);
  const rows = notes.map((_,id) => ({competitionId:702,id,stats:{
    fieldGoals:'13-29',threePointers:'5-8',freeThrows:'8-8',points:39,rebounds:11,assists:10,
    steals:3,blocks:3,turnovers:0
  }}));
  const results = await editor.briefs(rows);
  expect(results.map(row => row.insight)).toEqual([notes[0],undefined,undefined,undefined,notes[4]]);
  const prompt = JSON.parse(fetch.mock.calls[0][1].body).messages[0].content;
  expect(prompt).toContain('真实命中率60%');
  expect(prompt).toContain('有效命中率53.4%');
  expect(prompt).not.toContain('直接参与');
});
