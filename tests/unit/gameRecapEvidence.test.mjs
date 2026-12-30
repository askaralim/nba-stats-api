import { expect, it } from 'vitest';
import editor from '../../services/swishEditorial.js';

const teams = [
  { name:'篮网', score:108, names:{a:'甲'}, fga:92, fgm:40, threes:10, oreb:16 },
  { name:'活塞', score:106, names:{b:'乙'}, fga:82, fgm:39, threes:12, oreb:8 },
];
const periods = [[22,28],[30,24],[25,29],[31,25]];
const closingPlays = [
  ['4:00',0,3,[100,101],[103,101]], ['2:00',1,2,[103,101],[103,103]],
  ['1:45',0,2,[103,103],[105,103]], ['1:01',1,3,[105,103],[105,106]],
  ['0.3',0,3,[105,106],[108,106]],
].map(([clock,side,points,before,after]) => ({ clock, side, points, before, after, quarter:4,
  player:side ? 'b':'a', action:points===3?'三分命中':'两分命中' }));

it('prefers verified late scoring load to full-game efficiency', () => {
  const result = editor.story({teams,periods,closingPlays});
  expect(result.insight).toContain('篮网100比101落后。此后篮网的8分里，甲独得8分');
  expect(result.fallback).toContain('0.3秒');
  expect(result.fallback).not.toContain('有效命中率');
});

it('rejects incomplete scoring chains and explains the shooting volume reversal instead', () => {
  const result = editor.story({teams,periods,closingPlays:closingPlays.filter((_,i)=>i!==2)});
  expect(result.insight).toContain('48.9% 对 54.9%');
  expect(result.insight).toContain('多抢了8个前场篮板，全场多出手10次');
  expect(result.insight).not.toContain('独得');
});

it('does not infer advantages from missing stats or a small gap', () => {
  for (const patch of [{oreb:null},{fgm:undefined},{threes:41},{fga:85}]) {
    expect(editor.story({teams:[{...teams[0],...patch},teams[1]],periods}).insight).toBe('');
  }
});

it('compares eFG when the winner converted fewer attempts into more points from the floor', () => {
  const winner = {...teams[0], fga:80, fgm:44, threes:12};
  expect(editor.story({teams:[winner,teams[1]],periods}).insight).toContain('少出手2次，但篮网的有效命中率达到62.5%');
});

it('identifies how a team won despite making fewer threes', () => {
  const result = editor.story({teams:[{...teams[0],paint:60},{...teams[1],paint:32,threes:14}],periods});
  expect(result.insight).toContain('少进4记三分，却在禁区以60比32占优');
});

it('keeps transition production distinct from points off turnovers', () => {
  const result = editor.story({teams:[{...teams[0],fastBreak:20,tov:7},{...teams[1],fastBreak:10,tov:18}],periods});
  expect(result.insight).toContain('快攻得分上，篮网也以20比10领先');
  expect(result.insight).not.toContain('失误得分');
});

it('includes the losing team’s perspective on quarter margins', () => {
  const draft = editor.story({teams, periods});
  expect(draft.facts).toContain('第三节结束活塞领先4分');
  expect(draft.facts).toContain('第四节结束活塞落后2分');
});
