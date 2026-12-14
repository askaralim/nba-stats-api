import { expect, it } from 'vitest';
import sync from '../../scripts/swish/sync.js';
import snapshots from '../../services/nbaSnapshots.js';
import season from '../../scripts/swish/season.js';

const event = (state, date) => ({id:'7',date,competitions:[{status:{type:{state}},
  competitors:['home','away'].map((homeAway,i)=>({homeAway,team:{id:String(i)},score:{displayValue:'0'}}))}]});

it('matches the ET calendar through midnight and includes the app date picker', () => {
  expect(snapshots.dayKey(new Date('2026-12-15T03:00Z'))).toBe('20261214');
  expect(snapshots.dayKey('2026-12-15')).toBe('20261215');
  expect(sync.gameDays(Date.parse('2026-11-01T04:30Z'))).toContain('2026-11-08');
  expect(sync.gameDays(Date.parse('2026-11-01T04:30Z'))).toContain('2026-10-29');
});
it('polls live games first and keeps pregame and finished data longer', () => {
  const now = Date.now();
  expect(sync.refreshAfter([event('post'),event('in')],now)).toBe(0);
  expect(sync.refreshAfter([event('pre',new Date(now+60000))],now)).toBe(60000);
  expect(sync.refreshAfter([event('pre',new Date(now+86400000))],now)).toBe(3600000);
  expect(sync.refreshAfter([event('post')],now)).toBe(21600000);
});
it('rejects incomplete or misidentified finals and drops unrelated payloads', () => {
  const header=event('post');
  expect(()=>sync.summaryFields('7',{header})).toThrow();
  expect(()=>sync.summaryFields('6',{header:event('pre')})).toThrow();
  expect(sync.summaryFields('7',{header:event('pre'),plays:[]})).not.toHaveProperty('plays');
  expect(sync.fixture(header).competitions[0].competitors[0].score).toBe('0');
});
it('accepts postseason and future seasons without admitting preseason or live games', () => {
  for(const type of [2,3,5]) expect(season.eligible({season:{year:2028,type},status:{type:{name:'STATUS_FINAL'}}})).toBe(true);
  expect(season.dates('2027-12-31','2028-01-01')).toHaveLength(2);
  expect(()=>season.dates('2027-01-01','2029-01-01')).toThrow();
});
