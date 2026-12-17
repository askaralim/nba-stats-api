import { expect, it } from 'vitest';
import { winProbability } from '../../utils/transform/winProbability.js';
import { summaryFields } from '../../scripts/swish/sync.js';

function play(id, period, time, awayScore = 0, homeScore = 0) {
  return { id, sequenceNumber: String(id), period: { number: period }, clock: { displayValue: time }, awayScore, homeScore };
}
const prob = (playId, homeWinPercentage) => ({ playId: String(playId), homeWinPercentage });
function sample(state = 'in') {
  return {
    header: { id: '123', competitions: [{ status: { type: { state } }, competitors: [{homeAway:'home'}, {homeAway:'away'}] }] },
    boxscore: { teams: [{}, {}], players: [{}, {}] },
    plays: [play(1, 1, '12:00'), play(2, 1, '11:55'), play(4, 1, '10:01', 3, 2), play(3, 1, '10:01', 3, 1)],
    winprobability: [prob(4, 0.48), prob(1, 0.57), prob(3, 0.45), prob(99, 0.7)],
  };
}

it('joins by id, keeps the last free throw at a clock and preserves the home perspective', () => {
  const data = sample();
  expect(winProbability(data)).toEqual([[1,720,0.57,0,0], [1,601,0.48,3,2]]);
  data.header.competitions[0].competitors.reverse();
  const snapshot = summaryFields('123',data);
  expect(snapshot.winProbability).toEqual([[1,720,0.57,0,0], [1,601,0.48,3,2]]);
  expect(snapshot).not.toHaveProperty('plays');
  expect(snapshot).not.toHaveProperty('winprobability');
});

it('keeps fractional seconds, multiple overtimes, and exact probabilities of 0 and 1', () => {
  const data = sample('post');
  data.plays = [play(9,6,'0.0',121,119),play(5,4,'0:00.3',101,101),play(7,5,'5:00',101,101)];
  data.winprobability = [prob(5,0.5),prob(7,1),prob(9,0)];
  expect(summaryFields('123',data).winProbability).toEqual([
    [4,0.3,0.5,101,101],[5,300,1,101,101],[6,0,0,121,119],
  ]);
});

it('ignores a stale score after a clock reset but keeps later corrections and late logging', () => {
  const data = sample();
  data.plays = [
    play(655,4,'6:10',87,82),play(583,4,'6:01',87,84),
    play(664,4,'36.1',95,97),play(657,4,'34.5',95,96),play(673,4,'28.7',95,96),
  ];
  data.winprobability = data.plays.map(p => prob(p.id,0.7));
  expect(winProbability(data).map(p => p[1])).toEqual([370,361,36.1,28.7]);
  data.plays = data.plays.slice(2,4);
  expect(winProbability(data)).toBeUndefined();
});

it('never invents pregame or missing points and does not block a valid boxscore', () => {
  expect(summaryFields('123',sample('pre'))).not.toHaveProperty('winProbability');
  const data = sample();
  data.plays.push(null, play(5,5,'5:01'), play(6,1,'12:10'), play(7,0,'2:00'), play(8,1,'0:66'),play(9,2,'0.0',null,3));
  data.winprobability = [null,prob(4,null),prob(1,0),prob(2,1.1),prob(3,-0.2),...[5,6,7,8,9].map(id=>prob(id,1))];
  for (const winprobability of [data.winprobability, undefined, {}, []]) {
    const result = summaryFields('123',{ ...data,winprobability });
    expect(result).not.toHaveProperty('winProbability');
    expect(result.boxscore).toBe(data.boxscore);
  }
});
