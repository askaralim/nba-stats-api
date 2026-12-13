import { it, expect } from 'vitest';
import events from '../../scripts/swish/highlights.js';
import sample from '../../scripts/swish/sample.js';

const players = new Map([['p','A'],['q','B']]);
function play(id, clock, score, side, value) {
  return { id: String(id), sequenceNumber: String(id), period: { number: 4 },
    clock: { displayValue: clock }, team: { id: side }, awayScore: score[0], homeScore: score[1],
    participants: [{ athlete: { id: side === 'A' ? 'p' : 'q' } }],
    scoringPlay: value > 0, scoreValue: value };
}
const plays = [
  play(1, '2:14', [0,3], 'B', 3), play(2, '38.5', [3,3], 'A', 3),
  { ...play(3, '25.5', [3,3], 'B', 0), text: 'turnover (White steals)',
    participants: [{ athlete: { id: 'q' } }, { athlete: { id: 'p' } }] },
  play(4, '24.1', [5,3], 'A', 2)
];
const periods = [[0,0],[0,0],[0,0],[5,3]];
const analyze = list => events.analyze(list, ['A','B'], periods, players);

it('deduplicates and orders decimal clocks, links a steal to the go-ahead score', () => {
  const result = analyze([...plays,plays[0]].reverse());
  expect(result.event_quality).toBe('verified');
  expect(result.highlights[0]).toMatchObject({ kind:'lead', player:'p', steal:'3', before:[3,3] });
  expect(result.highlights[1]).toMatchObject({ kind:'tie', clock:'38.5' });
  expect(JSON.stringify(result)).not.toContain('turnover');
});
it('rejects missing events, incorrect final scores and period mismatches', () => {
  expect(analyze([]).highlights).toEqual([]);
  expect(analyze([...plays,play(5,'0.0',[4,3],'B',0)]).highlights).toEqual([]);
  expect(analyze(plays.slice(1)).highlights).toEqual([]);
});
it('marks corrected feeds and does not credit an unrelated steal', () => {
  const result = analyze([...plays.slice(0,3),play(5,'25.0',[2,3],'A',0),plays[3]]);
  expect(result.event_quality).toBe('reconstructed');
  expect(result.highlights[0].steal).toBeUndefined();
});
it('reproduces the Murray comparison score without a win bonus', () => {
  expect(sample.gameScore({ pts:31,fgm:11,fga:18,fta:5,ftm:4,oreb:0,dreb:5,
    stl:2,ast:4,blk:1,pf:2,tov:0 })).toBe(28.6);
});

import season from '../../scripts/swish/season.js';
import scoring from '../../utils/transform/playerScoring.js';

it('uses Eastern game days across DST and validates the backfill range', () => {
  expect(sample.easternDay('2026-10-31T04:30Z')).toBe('2026-10-31');
  expect(sample.easternDay('2026-11-02T04:30Z')).toBe('2026-11-01');
  expect(season.dates('2026-10-31','2026-11-02')).toEqual(['2026-10-31','2026-11-01','2026-11-02']);
  expect(() => season.dates('2026-11-31','2026-12-02')).toThrow();
});
it('only imports finals in the selected regular season', () => {
  const event = { season:{ year:2027,type:2 }, status:{ type:{ name:'STATUS_FINAL' } } };
  expect(season.eligible(event)).toBe(true);
  expect(season.eligible({ ...event,season:{ year:2027,type:1 } })).toBe(false);
  expect(season.eligible({ ...event,status:{ type:{ name:'STATUS_IN_PROGRESS' } } })).toBe(false);
});
it('distinguishes the ESPN inactive placeholder from zero rounded minutes', () => {
  const row = { active:false,reason:"COACH'S DECISION",stats:['--','0','0-0'] };
  const keys = ['minutes','points','fg'];
  expect(sample.didNotPlay(row,keys)).toBe(true);
  expect(sample.didNotPlay({ ...row,reason:null },keys)).toBe(true);
  expect(sample.didNotPlay({ ...row,stats:['0','0','0-0'] },keys)).toBe(false);
  expect(sample.didNotPlay({ ...row,stats:['--','2','1-1'] },keys)).toBe(false);
});
it('adds exactly two GIS points for the win', () => {
  const p = { stats:{ points:'28', rebounds:'17', assists:'2' } };
  expect(scoring.calculateGIS(p,true) - scoring.calculateGIS(p,false)).toBeCloseTo(2);
});

import { recap } from '../../scripts/swish/recap.js';

it('keeps away/home order and separates overtime from second-half totals', () => {
  const game = { game_id:'g', away_id:'A', home_id:'B', away_score:105, home_score:103,
    periods:[[20,30],[25,20],[25,20],[30,30],[5,3]], event_quality:'verified',
    highlights:[{ kind:'lead', side:0, player:'p', quarter:5, clock:'4.0', before:[103,103], after:[105,103] }] };
  const rows = ['A','B'].map(team_id => ({ game_id:'g', team_id, player_id:team_id, gis:'20' }));
  const result = quality => recap({ ...game,event_quality:quality },rows,new Map([['p','Player']]));
  expect(result('verified')).toMatchObject({ winner:'A', final:[105,103], secondHalf:[55,50],
    overtime:[[5,3]], moments:[{ player:'Player', clock:'4.0' }] });
  expect(result('reconstructed').moments).toEqual([]);
  expect(result('unverified').moments).toEqual([]);
});
