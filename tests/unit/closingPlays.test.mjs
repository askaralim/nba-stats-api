import { it, expect } from 'vitest';
import sync from '../../scripts/swish/sync.js';

function fixture(quarter = 4) {
  const competitors = ['away','home'].map((homeAway, side) => ({
    homeAway, team: { id: String(side) }, score: side ? '5' : '7',
    linescores: Array.from({length:quarter}, (_,i) => ({
      displayValue: i === 0 ? '2' : i === quarter-1 ? (side ? '3' : '5') : '0',
    })),
  }));
  const players = competitors.map(({team}, side) => ({
    team, statistics: [{ athletes: (side ? ['h'] : ['a','b']).map(id => ({athlete:{id}})) }],
  }));
  function play(id, clock, side, ids, score, points, type, value = points, text = '') {
    return { id:String(id), sequenceNumber:String(id), clock:{displayValue:clock},
      period:{number:quarter}, team:competitors[side].team, type:{text:type}, text,
      participants:ids.map(id => ({athlete:{id}})), awayScore:score[0], homeScore:score[1],
      scoringPlay:points > 0, scoreValue:points, shootingPlay:value > 0, pointsAttempted:value };
  }
  const plays = [
    { ...play(1,'11:00',0,['a'],[1,0],2,'Jump Shot'), period:{number:1} },
    { ...play(2,'10:00',1,['h'],[2,2],2,'Jump Shot'), period:{number:1} },
    play(3,quarter === 4 ? '5:01' : '5:00',0,['a'],[4,2],2,'Jump Shot'),
    play(4,'2:00',0,['a'],[5,2],1,'Free Throw - 1 of 1'),
    play(5,'8.0',1,['h'],[5,2],0,'Driving Floating Jump Shot',2),
    play(6,'7.8',0,['b'],[5,2],0,'Defensive Rebound'),
    play(7,'6.0',0,['b','h'],[5,2],0,'Lost Ball Turnover',0,'turnover (H steals)'),
    play(8,'1.8',1,['h'],[5,5],3,'Jump Shot'),
    play(9,'0.3',0,['a','b'],[7,5],2,'Turnaround Fade Away Jump Shot',2,'A makes 15-foot shot (B assists)'),
  ];
  return { header:{id:'1',competitions:[{status:{type:{state:'post'}},competitors}]},
    boxscore:{players, teams:competitors}, plays };
}

const fields = data => sync.summaryFields('1', data);

it('retains only verified closing events despite an earlier scoring correction', () => {
  const data = fixture();
  data.plays.push(data.plays[3]);
  data.plays.reverse();
  const result = fields(data);
  expect(result).not.toHaveProperty('plays');
  expect(result.closingPlays.map(e => e.action)).toEqual([
    '罚球命中','突破抛投不中','防守篮板','抢断','三分命中','转身后仰跳投命中',
  ]);
  expect(result.closingPlays[0]).toMatchObject({ player:'a', freeThrow:1, freeThrows:1 });
  expect(result.closingPlays[3]).toMatchObject({ side:1, player:'h', points:0 });
  expect(result.closingPlays.at(-1)).toMatchObject({ clock:'0.3', quarter:4, side:0, player:'a',
    assist:'b', before:[5,5], after:[7,5], points:2, distance:15 });
});

it('uses the final overtime only and includes the five-minute boundary', () => {
  const data = fixture(6);
  data.plays.at(-1).participants[1].athlete.id = 'h';
  const rows = fields(data).closingPlays;
  expect(rows[0]).toMatchObject({ clock:'5:00', quarter:6 });
  expect(rows.at(-1)).not.toHaveProperty('assist');
});

it('keeps the boxscore without publishing missing, live or inconsistent play data', () => {
  for (const edit of [
    d => { delete d.plays; },
    d => { d.header.competitions[0].status.type.state = 'in'; },
    d => { d.header.competitions[0].competitors[0].score = '8'; },
    d => { d.plays[4].awayScore = 4; },
    d => { d.plays[0].scoreValue = 3; },
    d => { d.plays.at(-1).participants[0].athlete.id = 'h'; },
    d => { d.plays.at(-1).pointsAttempted = 3; },
    d => { d.plays[4].clock = null; },
  ]) {
    const data = fixture();
    edit(data);
    expect(fields(data)).not.toHaveProperty('closingPlays');
    expect(fields(data).boxscore).toBe(data.boxscore);
  }
});
