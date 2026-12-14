import { it, expect, vi } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WebServer = require('../../server');
const nba = require('../../services/nbaService');
const editor = require('../../services/swishEditorial');

it('annotates finished leaders only, leaving the full ranking untouched', async () => {
  const app = new WebServer(0).getApp();
  const performers = Array.from({length:12}, (_,i) => ({id:i+1, competitionId:i===0?'live':'final'}));
  vi.spyOn(nba,'getTodayTopPerformersByGIS').mockResolvedValue({performers,hasFinishedGames:true});
  vi.spyOn(nba,'getScoreboard').mockResolvedValue({events:[{id:'final'}]});
  vi.spyOn(nba,'_getEventGameStatus').mockReturnValue(3);
  const generate = vi.spyOn(editor,'briefs').mockImplementation(async rows => rows.map(p=>({...p,insight:'test'})));
  try {
    const url = '/api/v1/nba/todayTopPerformers?date=20261214&scope=';
    const notes = (await request(app).get(url+'briefs')).body.data.performers;
    expect(notes).toHaveLength(10);
    expect(notes[0].insight).toBeUndefined();
    expect(notes[1].insight).toBe('test');
    expect((await request(app).get(url+'all')).body.data.performers).toEqual(performers);
    expect(generate).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it('does not generate a recap for a scheduled or live game', async () => {
  const app = new WebServer(0).getApp();
  const transform = require('../../utils/gameTransformer');
  vi.stubEnv('SWISH_RDS_FINALS','true');
  vi.spyOn(editor,'collectedGame').mockResolvedValue(null);
  vi.spyOn(nba,'getGameDetails').mockResolvedValue({event:{},summaryData:{boxscore:{}}});
  const generate = vi.spyOn(editor,'savedSummary');
  const status = vi.spyOn(transform,'transformGame');
  try {
    for (const gameStatus of [1,2]) {
      status.mockReturnValue({gameStatus});
      await request(app).get('/api/v1/nba/games/401910099/summary').expect(400);
    }
    expect(generate).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
