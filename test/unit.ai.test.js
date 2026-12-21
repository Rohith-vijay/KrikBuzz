import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkGrounded, numbersIn } from '../src/ai/grounding.js';
import { localCheck, moderate } from '../src/ai/moderation.js';
import { askMatch, REFUSAL, ruleAnswer } from '../src/ai/ask.js';
import { generateCommentary, templateCommentary } from '../src/ai/commentary.js';
import { templateSummary, inningsFacts } from '../src/ai/summary.js';
import { buildScorecard } from '../src/cricket/scoreboard.js';
import { advance, nextDelivery, startInnings, mulberry32 } from '../src/cricket/engine.js';
import { MemoryLimiter } from '../src/auth.js';

/** A fake LLM that returns a canned string, to test the guardrails around it. */
const fakeLLM = (reply) => ({ available: true, complete: async () => (typeof reply === 'function' ? reply() : reply) });

function sampleCard(ballsWanted = 40) {
  const rng = mulberry32(3);
  let state = startInnings(1, 1, 10);
  const balls = [];
  for (let i = 0; i < ballsWanted; i++) {
    const d = nextDelivery(state, rng);
    balls.push({ ...d, seq: i + 1 });
    state = advance(state, d).state;
  }
  return buildScorecard(balls, { overs: 10 });
}
const meta = { title: 'A vs B', teamA: 'Deccan Dynamos', teamB: 'Northern Strikers', overs: 10 };

test('grounding: numbers in digits and words are detected', () => {
  assert.deepEqual([...numbersIn('scored 45 off 30, twelve fours')].sort(), ['12', '30', '45']);
  assert.deepEqual([...numbersIn('hits a six and a four')], []); // cricket terms, not claims
});

test('grounding: rejects any number not in the facts', () => {
  const facts = { runs: 45, balls: 30, name: 'Rao' };
  assert.equal(checkGrounded('Rao has 45 off 30.', facts).ok, true);
  const bad = checkGrounded('Rao has 45 off 30 and averages 52.3 this season.', facts);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.unsupported, ['52.3']);
});

test('commentary: falls back to the template when the LLM invents a number', async () => {
  const b = { over: 3, ballInOver: 2, batter: 'Arjun Rao', bowler: 'Mohit Rana', battingTeam: 'X', batRuns: 4, extras: 0, extraType: null, isWicket: false };
  const r = await generateCommentary(fakeLLM('Rao smashes his 23rd four of the season!'), b);
  assert.equal(r.source, 'template-guarded');
  const ok = await generateCommentary(fakeLLM('Rao drives Rana through cover for four!'), b);
  assert.equal(ok.source, 'llm');
  const down = await generateCommentary(fakeLLM(() => { throw new Error('timeout'); }), b);
  assert.equal(down.source, 'template');
  assert.match(templateCommentary(b), /Rao|four|Short/i);
});

test('moderation: blocks abuse incl. leetspeak/Hinglish, allows banter', async () => {
  for (const t of ['you are a f*ck1ng idiot fuuuck', 'ch00tiya bowler', 'madarchod', 'kys loser', 'b h e n c h o d']) {
    // "b h e n c h o d" is caught by squashing spaces
    assert.equal(localCheck(t).allowed, false, t);
  }
  for (const t of ['What a shot!', 'grapes are sour for the bowlers', 'Dickson is in the grandstand', 'Rao is batting like a legend']) {
    assert.equal(localCheck(t).allowed, true, t);
  }
  assert.equal((await moderate(null, 'visit http://spam.example now')).allowed, false);
  assert.equal((await moderate(fakeLLM('BLOCK'), 'people from that state are all thieves')).allowed, false);
  assert.equal((await moderate(fakeLLM('ALLOW'), 'bowling was poor today')).allowed, true);
  assert.equal((await moderate(fakeLLM(() => { throw new Error('down'); }), 'nice one')).allowed, true);
});

test('ask: deterministic answers come from the scorecard', () => {
  const card = sampleCard();
  const top = [...card.innings[0].batting].sort((a, b) => b.runs - a.runs)[0];
  const r = ruleAnswer('who is the top scorer?', card, null);
  assert.equal(r.intent, 'top_scorer');
  assert.ok(r.answer.includes(top.name));
  assert.ok(r.answer.includes(String(top.runs)));
  const s = ruleAnswer("what's the score", card, null);
  assert.ok(s.answer.includes(`${card.innings[0].runs}/${card.innings[0].wickets}`));
  const rr = ruleAnswer('current run rate?', card, null);
  assert.ok(rr.answer.includes(String(card.innings[0].runRate)));
});

test('ask: refuses speculation and out-of-data questions', async () => {
  const card = sampleCard();
  for (const q of ['Who will win?', "What is Rao's career average?", 'Will they reach 200?', 'How is the weather?']) {
    const r = await askMatch({ question: q, card, meta, llm: fakeLLM('They will surely win by 30 runs') });
    assert.equal(r.answer, REFUSAL, q);
  }
});

test('ask: an LLM answer with an invented number is replaced by a refusal', async () => {
  const card = sampleCard();
  const r = await askMatch({ question: 'describe the bowling attack', card, meta, llm: fakeLLM('The attack has an average speed of 141 kph.') });
  assert.equal(r.answer, REFUSAL);
  assert.equal(r.source, 'llm-rejected');
  const ok = await askMatch({ question: 'describe the bowling attack', card, meta, llm: fakeLLM('Five bowlers have been used.') });
  // "five" is not in the facts unless five bowlers actually bowled
  const bowlers = card.innings[0].bowling.length;
  assert.equal(ok.answer === REFUSAL, bowlers !== 5);
});

test('ask: no LLM configured -> unknown questions are refused, never guessed', async () => {
  const r = await askMatch({ question: 'which bowler looks the most tired?', card: sampleCard(), meta, llm: null });
  assert.equal(r.answer, REFUSAL);
});

test('innings summary always has exactly 3 grounded highlights', () => {
  const card = sampleCard(60);
  const f = inningsFacts(card.innings[0], card);
  const s = templateSummary(f);
  assert.equal(s.highlights.length, 3);
  for (const h of s.highlights) assert.equal(checkGrounded(h, f).ok, true, h);
});

test('rate limiter: 5 per window, then blocked', async () => {
  const l = new MemoryLimiter();
  for (let i = 0; i < 5; i++) assert.equal((await l.hit('u1', 5, 10_000)).allowed, true);
  const r = await l.hit('u1', 5, 10_000);
  assert.equal(r.allowed, false);
  assert.ok(r.retryAfterMs > 0);
  assert.equal((await l.hit('u2', 5, 10_000)).allowed, true);
});
