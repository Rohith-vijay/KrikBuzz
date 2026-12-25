import { checkGrounded, oneLine } from './grounding.js';

const pick = (arr, rng = Math.random) => arr[Math.floor(rng() * arr.length)];
const last = (name) => name.split(' ').slice(-1)[0];

/** Deterministic commentary: always available, always correct. */
export function templateCommentary(b, rng = Math.random) {
  const bt = last(b.batter);
  const bw = last(b.bowler);
  if (b.isWicket) {
    return pick({
      bowled: [`${bw} knocks back the stumps, ${bt} has to go!`, `Bowled him! ${bw} beats ${bt} all ends up.`],
      caught: [`${bt} goes for it and is caught! ${bw} strikes.`, `In the air... and taken! ${bt} departs off ${bw}.`],
      lbw: [`Plumb in front! ${bt} is lbw to ${bw}.`, `${bw} traps ${bt} on the pads, finger goes up.`],
      'run out': [`Mix-up in the middle and ${bt} is run out!`, `Direct hit! ${bt} is short of the crease.`],
    }[b.wicketKind] || [`Wicket! ${bt} is out.`], rng);
  }
  if (b.extraType === 'wide') {
    return b.extras >= 5
      ? `${bw} sprays it down leg, wide and away to the fence for five wides.`
      : pick([`Wide called, ${bw} drifts it too far.`, `${bw} loses his line, that's a wide.`], rng);
  }
  if (b.extraType === 'noball') {
    return b.batRuns === 4
      ? `No-ball from ${bw} and ${bt} smashes it for four, free hit coming!`
      : `No-ball from ${bw}, ${bt} takes a run. Free hit next.`;
  }
  if (b.extraType === 'legbye') return `Off the pads, they scamper a leg bye.`;
  if (b.extraType === 'bye') return `Beats everyone, they sneak a bye.`;
  switch (b.batRuns) {
    case 0: return pick([`${bw} beats the bat, dot ball.`, `Defended solidly by ${bt}.`, `Good length from ${bw}, no run.`], rng);
    case 1: return pick([`${bt} nudges it into the gap for a single.`, `Worked away, easy single.`, `${bt} rotates the strike.`], rng);
    case 2: return pick([`${bt} places it well and they come back for two.`, `Good running, two runs.`], rng);
    case 3: return `Superb running between the wickets, three taken.`;
    case 4: return pick([`FOUR! ${bt} drives ${bw} through the covers.`, `Cracking shot, ${bt} finds the fence.`, `Short and punished, four runs!`], rng);
    case 6: return pick([`SIX! ${bt} launches ${bw} into the stands!`, `That is huge! ${bt} clears the rope.`, `Maximum! ${bt} picks the length early.`], rng);
    default: return `${bt} takes ${b.batRuns}.`;
  }
}

const SYSTEM = `You are a lively cricket TV commentator. Write ONE line (max 22 words) about the delivery described in the JSON.
Use only the facts in the JSON. Do not mention any number, record, statistic or player that is not in the JSON. No hashtags, no emojis, no quotes.`;

/** Facts the model is allowed to see: the ball only (plus the live score line). */
export function commentaryFacts(b) {
  return {
    over: `${b.over - 1}.${b.ballInOver}`,
    batter: b.batter,
    bowler: b.bowler,
    batting_team: b.battingTeam,
    runs_off_bat: b.batRuns,
    extras: b.extras,
    extra_type: b.extraType,
    wicket: b.isWicket ? { kind: b.wicketKind, player_out: b.playerOut } : null,
    score_after_ball: b.score ? `${b.score.runs}/${b.score.wickets}` : undefined,
  };
}

const BATCH_SYSTEM = `You are a lively cricket TV commentator. The JSON is a list of deliveries, oldest first, each with an "id".
For EACH delivery write one line (max 22 words) in the form id|commentary and nothing else.
Use only the facts of that delivery. Do not mention any number, record, statistic or player that is not in it. No hashtags, no emojis, no quotes.`;

/** A model line is shown only if every number in it is in that ball's own data. */
function guard(raw, facts, fallback) {
  const text = oneLine(raw, 180);
  if (!text) return { text: fallback, source: 'template' };
  if (!checkGrounded(text, facts).ok) return { text: fallback, source: 'template-guarded' };
  return { text, source: 'llm' };
}

/**
 * Generates commentary for one ball, off the hot path. Returns the text and its source.
 * Falls back to the template when the LLM is missing, slow, or ungrounded.
 */
export async function generateCommentary(llm, b, fallback = templateCommentary(b)) {
  if (!llm?.available) return { text: fallback, source: 'template' };
  const facts = commentaryFacts(b);
  try {
    const raw = await llm.complete({ system: SYSTEM, user: JSON.stringify(facts), maxTokens: 60, temperature: 0.8, timeoutMs: 5000, lane: 'background' });
    return guard(raw, facts, fallback);
  } catch {
    return { text: fallback, source: 'template' };
  }
}

/** One LLM call for several balls. Each line is checked against its own ball; a missing line gets its template. */
export async function generateBatch(llm, items) {
  const facts = items.map(({ ball }) => commentaryFacts(ball));
  const raw = await llm.complete({
    system: BATCH_SYSTEM,
    user: JSON.stringify(facts.map((f, i) => ({ id: i + 1, ...f }))),
    maxTokens: 60 * items.length,
    temperature: 0.8,
    timeoutMs: 6000,
    lane: 'background',
  });
  const lines = new Map();
  for (const l of String(raw).split('\n')) {
    const m = /^\s*(\d+)\s*\|\s*(.+)$/.exec(l);
    if (m) lines.set(Number(m[1]), m[2]);
  }
  return items.map(({ template }, i) => guard(lines.get(i + 1), facts[i], template));
}

/**
 * Every ball gets a line, within a free-tier quota. A ball every 2.5 s is 24 a minute,
 * more than small LLM plans allow, so balls that arrive within `gapMs` of the last call
 * share the next one: ~12 calls a minute however many matches are running.
 * With nobody watching, no calls are made.
 *
 * A ball the AI missed (slow provider, quota, no audience, rejected line) shows its template
 * at once and goes on the `late` list. Later calls carry a few late balls along, newest
 * first, so catching up costs no extra calls; `onLate` then replaces the template.
 *
 * `dailyCalls` spreads a free plan's daily quota over the day. Up to `burst` calls are saved
 * up while nobody watches. Below half of that, balls show their template at once and one call
 * per four gaps upgrades them; at zero, a call is made whenever the allowance has grown by one.
 */
export class Commentator {
  constructor(llm, { gapMs = 5000, maxBatch = 8, maxLate = 48, dailyCalls = Infinity, burst = 60, hasAudience = () => true } = {}) {
    Object.assign(this, { llm, gapMs, maxBatch, maxLate, dailyCalls, burst, hasAudience });
    this.allowance = burst;
    this.allowanceAt = Date.now();
    this.queue = [];
    this.late = [];
    this.busy = false;
    this.lastCallAt = 0;
    this.timer = null;
  }

  usable() {
    if (!this.llm) return false;
    return this.llm.availableFor ? this.llm.availableFor('background') : this.llm.available;
  }

  /** Calls we may make right now without using up the day's quota early. */
  callsLeft() {
    if (!Number.isFinite(this.dailyCalls)) return Infinity;
    const now = Date.now();
    this.allowance = Math.min(this.burst, this.allowance + ((now - this.allowanceAt) * this.dailyCalls) / 86_400_000);
    this.allowanceAt = now;
    return this.allowance;
  }

  /** Resolves with { text, source }; never rejects. `onLate` gets an AI line that arrives after that. */
  line(ball, template = templateCommentary(ball), onLate = null) {
    if (!this.usable() || !this.hasAudience()) {
      this.missed({ ball, template, onLate, tries: 0 });
      return Promise.resolve({ text: template, source: 'template' });
    }
    const left = this.callsLeft();
    if (left < this.burst / 2) {
      this.missed({ ball, template, onLate, tries: 0 });
      if (left >= 1 && !this.busy && !this.timer && Date.now() - this.lastCallAt >= this.gapMs * 4) this.flush();
      return Promise.resolve({ text: template, source: 'template' });
    }
    return new Promise((resolve) => {
      this.queue.push({ ball, template, resolve, onLate, tries: 0 });
      // a very fast simulator: the oldest balls settle for their template instead of piling up
      while (this.queue.length > this.maxBatch) {
        const old = this.queue.shift();
        old.resolve({ text: old.template, source: 'template' });
        this.missed(old);
      }
      this.schedule();
    });
  }

  missed({ ball, template, onLate, tries }) {
    if (!onLate || tries >= 3) return;
    this.late.push({ ball, template, onLate, tries, resolve: ({ text, source }) => { if (source === 'llm') onLate({ text, source }); } });
    this.late.sort((a, b) => a.ball.seq - b.ball.seq);
    if (this.late.length > this.maxLate) this.late.splice(0, this.late.length - this.maxLate);
  }

  schedule() {
    if (this.busy || this.timer || !this.queue.length) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, Math.max(0, this.lastCallAt + this.gapMs - Date.now()));
    this.timer.unref?.(); // pending commentary never keeps a stopping server alive
  }

  async flush() {
    const items = this.queue.splice(0);
    const room = this.maxBatch - items.length;
    if (room > 0) items.unshift(...this.late.splice(-room));
    if (!items.length) return;
    this.busy = true;
    this.callsLeft();
    this.allowance -= 1;
    this.lastCallAt = Date.now();
    let out = null;
    try { out = await generateBatch(this.llm, items); } catch { /* templates below */ }
    items.forEach((it, i) => {
      const r = out?.[i] || { text: it.template, source: 'template' };
      it.resolve(r);
      if (r.source !== 'llm') this.missed({ ...it, tries: it.tries + 1 });
    });
    this.busy = false;
    this.schedule();
  }
}
