import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScorecard, bucketFor, scorePrediction, oversString, runRate } from '../src/cricket/scoreboard.js';
import { advance, nextDelivery, replayState, startInnings, mulberry32 } from '../src/cricket/engine.js';

const meta = { overs: 2, teamA: 'A', teamB: 'B' };
let seq = 0;
const ball = (o) => ({
  seq: ++seq, game: 1, innings: 1, over: 1, ballInOver: 1, battingTeam: 'A', bowlingTeam: 'B',
  batter: 'P1', nonStriker: 'P2', bowler: 'B1', batRuns: 0, extras: 0, extraType: null,
  isLegal: true, isWicket: false, wicketKind: null, playerOut: null, ...o,
});

test('overs count legal balls only; wides and no-balls do not advance the over', () => {
  seq = 0;
  const balls = [
    ball({ batRuns: 4 }),
    ball({ extraType: 'wide', extras: 1, isLegal: false }),
    ball({ extraType: 'noball', extras: 1, batRuns: 1, isLegal: false }),
    ball({ batRuns: 1 }),
  ];
  const inn = buildScorecard(balls, meta).innings[0];
  assert.equal(inn.legalBalls, 2);
  assert.equal(inn.overs, '0.2');
  assert.equal(inn.runs, 4 + 1 + 2 + 1);
  assert.equal(inn.runRate, 24); // 8 runs off 2 balls
  assert.deepEqual(inn.extras, { wide: 1, noball: 1, bye: 0, legbye: 0, total: 2 });
});

test('batter balls exclude wides; bowler is not charged byes/leg-byes', () => {
  seq = 0;
  const inn = buildScorecard([
    ball({ extraType: 'wide', extras: 1, isLegal: false }),
    ball({ extraType: 'legbye', extras: 1 }),
    ball({ extraType: 'bye', extras: 2 }),
    ball({ batRuns: 6 }),
  ], meta).innings[0];
  const p1 = inn.batting.find((b) => b.name === 'P1');
  assert.equal(p1.balls, 3);
  assert.equal(p1.runs, 6);
  assert.equal(p1.sixes, 1);
  const b1 = inn.bowling[0];
  assert.equal(b1.runs, 7); // 1 wide + 6, not the 3 byes/leg-byes
  assert.equal(inn.runs, 10);
});

test('wickets: run-outs are not credited to the bowler; fall of wickets recorded', () => {
  seq = 0;
  const inn = buildScorecard([
    ball({ batRuns: 2 }),
    ball({ isWicket: true, wicketKind: 'bowled', playerOut: 'P1' }),
    ball({ batter: 'P3', isWicket: true, wicketKind: 'run out', playerOut: 'P3' }),
  ], meta).innings[0];
  assert.equal(inn.wickets, 2);
  assert.equal(inn.bowling[0].wickets, 1);
  assert.equal(inn.fallOfWickets.length, 2);
  assert.deepEqual(inn.fallOfWickets[0], { wicket: 1, runs: 2, overs: '0.2', player: 'P1', seq: 2, partnership: { runs: 2, balls: 2, batters: ['P1', 'P2'] } });
  assert.equal(inn.batting.find((b) => b.name === 'P1').howOut, 'bowled b B1');
});

test('chase: target, required rate and result', () => {
  seq = 0;
  const first = [ball({ batRuns: 6 }), ball({ batRuns: 4 })];
  // innings 1 is complete when innings 2 starts
  const second = [ball({ innings: 2, battingTeam: 'B', bowlingTeam: 'A', batRuns: 4 })];
  let card = buildScorecard([...first, ...second], meta);
  assert.equal(card.target, 11);
  assert.equal(card.runsNeeded, 7);
  assert.equal(card.ballsLeft, 11);
  assert.equal(card.requiredRunRate, runRate(7, 11));
  assert.equal(card.result, null);
  card = buildScorecard([...first, ...second, ball({ innings: 2, battingTeam: 'B', bowlingTeam: 'A', batRuns: 6 }),
    ball({ innings: 2, battingTeam: 'B', bowlingTeam: 'A', batRuns: 1 })], meta);
  assert.equal(card.complete, true);
  assert.equal(card.result, 'B won by 10 wickets');
});

test('prediction buckets and scoring: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(bucketFor(0), '0-5');
  assert.equal(bucketFor(5), '0-5');
  assert.equal(bucketFor(6), '6-10');
  assert.equal(bucketFor(10), '6-10');
  assert.equal(bucketFor(11), '11+');
  assert.equal(scorePrediction('6-10', 8), 10);
  assert.equal(scorePrediction('0-5', 8), 3);
  assert.equal(scorePrediction('11+', 8), 3);
  assert.equal(scorePrediction('0-5', 14), 0);
  assert.equal(scorePrediction('11+', 2), 0);
});

test('oversString', () => {
  assert.equal(oversString(0), '0.0');
  assert.equal(oversString(13), '2.1');
});

test('engine: a full simulated game is internally consistent with the scorecard', () => {
  const rng = mulberry32(42);
  let state = startInnings(1, 1, 5);
  const balls = [];
  let s = 0;
  for (let i = 0; i < 1000; i++) {
    const d = nextDelivery(state, rng);
    const r = advance(state, d);
    balls.push({ ...d, seq: ++s });
    state = r.state;
    if (r.gameEnded) break;
  }
  const card = buildScorecard(balls, { overs: 5 });
  assert.equal(card.complete, true);
  assert.ok(card.result);
  for (const inn of card.innings) {
    assert.ok(inn.legalBalls <= 30);
    assert.ok(inn.wickets <= 10);
    const batRuns = inn.batting.reduce((a, b) => a + b.runs, 0);
    assert.equal(batRuns + inn.extras.total, inn.runs, 'batting runs + extras = total');
    const bowlWkts = inn.bowling.reduce((a, b) => a + b.wickets, 0);
    assert.ok(bowlWkts <= inn.wickets);
    // a bowler never bowls two overs in a row
    const byOver = new Map(balls.filter((b) => b.innings === inn.innings).map((b) => [b.over, b.bowler]));
    for (let o = 2; o <= byOver.size; o++) assert.notEqual(byOver.get(o), byOver.get(o - 1));
  }
  assert.equal(state.game, 2, 'state rolls into the next game');
});

test('engine: replayState rebuilds the exact live state after a restart', () => {
  const rng = mulberry32(7);
  let state = startInnings(3, 1, 4);
  const balls = [];
  for (let i = 0; i < 37; i++) {
    const d = nextDelivery(state, rng);
    balls.push(d);
    state = advance(state, d).state;
  }
  assert.deepEqual(replayState(balls, 4), state);
});
