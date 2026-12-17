import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
const require = createRequire(import.meta.url);
const WebServer = require('../../server');
const db = require('../../config/db');
const nba = require('../../services/nbaService');
const teams = require('../../services/teamService');
const scraper = require('../../services/espnScraperService');
const players = require('../../services/playerService');
const app = new WebServer(0).getApp();
const upstream = vi.fn();
const configured = db.isConfigured;
beforeEach(() => {
  vi.stubEnv('SWISH_SNAPSHOT_READS','games,teams,players,league');
  vi.stubGlobal('fetch',upstream);
  db.isConfigured = true;
  nba.cache.clear();
  teams.cache.clear();
  scraper.cache.clear();
  players.cache.clear();
});
afterEach(() => {
  db.isConfigured = configured;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(upstream).not.toHaveBeenCalled();
});

it('returns a confirmed empty slate, but signals a missing slate with 503', async () => {
  const query = vi.spyOn(db,'query').mockResolvedValue({ rows: [] });
  query.mockResolvedValueOnce({ rows: [{payload:{day:{date:'2026-12-01'},events:[]}}] });
  const result = await request(app).get('/api/v1/nba/games/today?date=20261201').expect(200);
  expect(result.body.data.games).toEqual([]);
  for (const path of ['games/today?date=20261202','games/401910102','todayTopPerformers?scope=all&date=20261202',
    'players/100/stats/current','teams/SA/roster','standings','stats/players','seasonLeaders']) {
    const response = await request(app).get('/api/v1/nba/'+path).expect(503);
    expect(response.body.error.code).toBe('SNAPSHOT_PENDING');
  }
});

it('reads live scores and Washington roster from snapshots', async () => {
  const transform = vi.spyOn(require('../../utils/gameTransformer'),'transformBoxscore').mockReturnValue({teams:[]});
  const winProbability = [[1,720,0.51,0,0], [3,10.5,0.48,67,66]];
  const query = vi.spyOn(db,'query').mockImplementation(async (_, [kind,id]) => {
    if (kind==='roster' && id==='was') return { rows: [{payload:{roster:[{id:'2'}]}}] };
    if (kind==='game' && id==='123456789') return { rows: [{payload:{boxscore:{},winProbability,header:{
      id,competitions:[{status:{type:{name:'STATUS_IN_PROGRESS'},period:3},
        competitors:['home','away'].map((homeAway,i)=>({homeAway,score:String(66+i),
          team:{id:String(i),abbreviation:i?'SA':'WSH',displayName:i?'San Antonio Spurs':'Washington Wizards'}}))}]
    }}}] };
    return {rows:[]};
  });
  const game = await request(app).get('/api/v1/nba/games/123456789').expect(200);
  expect(transform).toHaveBeenCalledWith({},false);
  expect(game.body.data).toMatchObject({winProbability,gameStatus:2,homeTeam:{score:66},awayTeam:{score:67}});
  await request(app).get('/api/v1/nba/teams/WSH/roster').expect(200);
  expect(query).toHaveBeenCalledWith(expect.any(String),['roster','was']);
});

it('builds a five-game log from the team at game time, including overtime and zero attempts', async () => {
  const line = {game_id:'1',team_id:'A',home_id:'B',away_id:'A',home_score:106,away_score:111,
    name:'Los Angeles Clippers',abbreviation:'LAC',overtime:1,pts:46,reb:15,ast:8,
    blk:3,stl:3,pf:2,tov:2,fgm:18,fga:35,tpm:2,tpa:6,ftm:0,fta:0};
  vi.spyOn(db,'query').mockResolvedValue({rows:[line]});
  const log = await players.getPlayerLast5Games('5104157');
  expect(log.events[0]).toMatchObject({gameResult:'W',atVs:'@',score:'111-106 OT',opponent:{id:'B'}});
  expect(log.events[0].stats).toEqual(['46','15','8','3','3','2','2','18-35','51.4','2-6','33.3','0-0','0.0']);
});

it('returns the last valid standings even after the writer TTL', async () => {
  const repo = require('../../repositories/standingsRepository');
  const standings = require('../../services/standingsService');
  vi.spyOn(repo,'getMeta').mockResolvedValue({fetched_at:new Date(0)});
  vi.spyOn(repo,'listEntries').mockResolvedValue(Array(30).fill({}));
  vi.spyOn(standings,'buildFromDbRows').mockReturnValue({season:2027});
  expect(await standings.getStandings({season:2027,seasonType:2})).toEqual({season:2027});
});

it('keeps all ten finished leaders for briefs while another game is live', async () => {
  vi.stubEnv('SWISH_RDS_FINALS','true');
  const editorial = require('../../services/swishEditorial');
  const finals = require('../../services/swishFinals');
  const rows = Array.from({length:11}, (_,i) => ({id:String(i),competitionId:'1',gis:80-i}));
  const games = ['STATUS_FINAL','STATUS_IN_PROGRESS'].map((name,i) => ({
    id:String(i+1),competitions:[{status:{type:{name}}}]
  }));
  vi.spyOn(nba,'getScoreboard').mockResolvedValue({events:games});
  vi.spyOn(finals,'performers').mockResolvedValue(rows);
  const details = vi.spyOn(nba,'getGameDetails').mockResolvedValue({summaryData:{boxscore:{}}});
  const transform = vi.spyOn(require('../../utils/gameTransformer'),'transformBoxscore').mockReturnValue({
    teams:[{name:'Spurs',starters:[{athleteId:'12',gis:99,name:'Player'}]}]
  });
  const annotate = vi.spyOn(editorial,'briefs').mockImplementation(async items => items);
  const path = '/api/v1/nba/todayTopPerformers?date=20261213&scope=';
  const full = await request(app).get(path+'all').expect(200);
  expect(full.body.data.performers[0].id).toBe('12');
  expect(transform).toHaveBeenCalledWith({},false);
  const notes = await request(app).get(path+'briefs').expect(200);
  expect(notes.body.data.performers).toEqual(rows.slice(0,10));
  expect(annotate).toHaveBeenCalledWith(rows.slice(0,10));
  expect(details).toHaveBeenCalledTimes(1);
});

it('never persists a live boxscore as a final during a snapshot transition', async () => {
  vi.stubEnv('SWISH_RDS_FINALS','true');
  vi.spyOn(require('../../services/swishFinals'),'performers').mockResolvedValue([]);
  vi.spyOn(nba,'getScoreboard').mockResolvedValue({events:[
    {id:'1',competitions:[{status:{type:{name:'STATUS_FINAL'}}}]}
  ]});
  vi.spyOn(nba,'getGameDetails').mockResolvedValue({summaryData:{
    header:{competitions:[{status:{type:{state:'in'}}}]},boxscore:{}
  }});
  const annotate = vi.spyOn(require('../../services/swishEditorial'),'briefs');
  await request(app).get('/api/v1/nba/todayTopPerformers?date=20261213&scope=briefs').expect(503);
  expect(annotate).not.toHaveBeenCalled();
});
