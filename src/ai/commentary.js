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

/**
 * Generates commentary off the hot path. Returns the text and its source.
 * Falls back to the template when the LLM is missing, slow, or ungrounded.
 */
export async function generateCommentary(llm, b) {
  const fallback = templateCommentary(b);
  if (!llm?.available) return { text: fallback, source: 'template' };
  const facts = commentaryFacts(b);
  try {
    const raw = await llm.complete({ system: SYSTEM, user: JSON.stringify(facts), maxTokens: 60, temperature: 0.8, timeoutMs: 2500 });
    const text = oneLine(raw, 180);
    if (!text) return { text: fallback, source: 'template' };
    // reject anything that states a number not in the ball data
    if (!checkGrounded(text, facts).ok) return { text: fallback, source: 'template-guarded' };
    return { text, source: 'llm' };
  } catch {
    return { text: fallback, source: 'template' };
  }
}
