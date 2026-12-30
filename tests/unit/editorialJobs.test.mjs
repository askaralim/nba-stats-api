import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const db = require('../../config/db');
const editor = require('../../services/swishEditorial');
const finals = require('../../services/swishFinals');
const { run } = require('../../scripts/swish/editorial');
const configured = db.isConfigured;

function setup(ids) {
  vi.stubEnv('SWISH_RDS_FINALS', 'true');
  db.isConfigured = true;
  return vi.spyOn(db, 'query').mockResolvedValueOnce({ rows: ids.map(game_id => ({game_id})) });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.isConfigured = configured;
});

it('does not request a model on an empty day', async () => {
  const query = setup([]);
  expect(await run('games','2026-12-29')).toEqual([]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'STATUS_FINAL'"), ['2026-12-29']);
});

it('keeps processing games after a failure and flags statistical fallback', async () => {
  setup(['1','2','3']);
  vi.spyOn(editor,'collectedGame').mockRejectedValueOnce(new Error()).mockResolvedValue({});
  vi.spyOn(editor,'savedSummary').mockResolvedValueOnce({source:'stats'}).mockResolvedValueOnce({source:'ai'});
  expect(await run('games','2026-12-29')).toEqual(['1','2']);
});

it('checks stored content for the top ten only', async () => {
  const players = Array.from({length:11},(_,id)=>({competitionId:'x', id}));
  setup(['x']).mockResolvedValueOnce({rows: players.slice(1).map(p=>({content_key:'brief:x:'+p.id}))});
  vi.spyOn(finals,'performers').mockResolvedValue(players);
  const briefs = vi.spyOn(editor,'briefs').mockResolvedValue([]);
  expect(await run('players','2026-12-29')).toEqual(['brief:x:0']);
  expect(briefs).toHaveBeenCalledWith(players.slice(0,10));
});
