import { checkGrounded, oneLine } from './grounding.js';

/**
 * Innings summary with exactly three highlights, built when an innings ends.
 * Highlights are selected by code from the scorecard (top bat, best bowler,
 * biggest over / turning point); the LLM may only rephrase the headline, and
 * its text must pass the same grounding check as commentary.
 */
export function inningsFacts(inn, card) {
  const topBat = [...inn.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  const topBowl = [...inn.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  const overs = Object.entries(inn.overRuns).map(([o, r]) => ({ over: Number(o), runs: r }));
  const bigOver = overs.sort((a, b) => b.runs - a.runs || a.over - b.over)[0];
  return {
    batting_team: inn.battingTeam,
    bowling_team: inn.bowlingTeam,
    score: `${inn.runs}/${inn.wickets}`,
    overs: inn.overs,
    run_rate: inn.runRate,
    fours: inn.fours,
    sixes: inn.sixes,
    top_batter: topBat && { name: topBat.name, runs: topBat.runs, balls: topBat.balls, fours: topBat.fours, sixes: topBat.sixes },
    best_bowler: topBowl && { name: topBowl.name, wickets: topBowl.wickets, runs: topBowl.runs, overs: topBowl.overs },
    biggest_over: bigOver,
    target: inn.innings === 1 ? inn.runs + 1 : null,
    result: inn.innings === 2 ? card.result : null,
  };
}

export function templateSummary(f) {
  const summary = f.result
    ? `${f.batting_team} finished on ${f.score} in ${f.overs} overs. ${f.result}.`
    : `${f.batting_team} posted ${f.score} in ${f.overs} overs, setting a target of ${f.target}.`;
  const highlights = [];
  if (f.top_batter) highlights.push(`${f.top_batter.name} top-scored with ${f.top_batter.runs} off ${f.top_batter.balls} (${f.top_batter.fours}x4, ${f.top_batter.sixes}x6).`);
  if (f.best_bowler) highlights.push(`${f.best_bowler.name} led the attack with ${f.best_bowler.wickets}/${f.best_bowler.runs} in ${f.best_bowler.overs} overs.`);
  if (f.biggest_over) highlights.push(`Over ${f.biggest_over.over} was the biggest, going for ${f.biggest_over.runs} runs.`);
  while (highlights.length < 3) highlights.push(`${f.fours} fours and ${f.sixes} sixes in the innings at ${f.run_rate} an over.`);
  return { summary, highlights: highlights.slice(0, 3) };
}

const SYSTEM = `Write a two-sentence cricket innings summary from the JSON. Use only names and numbers present in the JSON. No emojis.`;

export async function generateSummary(llm, inn, card) {
  const facts = inningsFacts(inn, card);
  const base = templateSummary(facts);
  if (!(llm?.availableFor ? llm.availableFor('background') : llm?.available)) return { ...base, source: 'template', facts };
  try {
    const raw = await llm.complete({ system: SYSTEM, user: JSON.stringify(facts), maxTokens: 120, temperature: 0.5, timeoutMs: 6000, lane: 'background' });
    const text = oneLine(raw, 360);
    if (text && checkGrounded(text, facts).ok) return { summary: text, highlights: base.highlights, source: 'llm', facts };
  } catch { /* fall through */ }
  return { ...base, source: 'template', facts };
}
