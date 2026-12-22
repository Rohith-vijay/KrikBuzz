import { checkGrounded, oneLine } from './grounding.js';
import { TEAMS } from '../cricket/engine.js';

/**
 * "Ask the match".
 * Pipeline:  question
 *   -> out-of-scope guard (predictions, careers, other matches...)  => refuse
 *   -> deterministic intent engine over the stored scorecard          => exact answer
 *   -> LLM over a FACTS sheet built from the database (only if needed)
 *        -> grounding check: every number must exist in FACTS          => else refuse
 * Numbers are always computed by code from stored balls, never by the model.
 */

export const REFUSAL = "I can only answer from this match's recorded ball-by-ball data, and it doesn't tell me that.";

const OUT_OF_SCOPE = [
  /\bwho\s+(will|would|is going to|gonna)\b/, /\bwill\b.*\b(win|lose|score|take|get|make)\b/, /\bpredict/, /\bodds\b/, /\bbet(ting)?\b/,
  /\bcareer\b/, /\baverage\b/, /\branking/, /\brecord\b/, /\bweather\b/, /\bpitch\b/, /\btoss\b/, /\bsalary\b/,
  /\bipl\b/, /\bworld cup\b/, /\blast (season|year|month|week)\b/, /\byesterday\b/, /\bnext (match|game|season)\b/,
  /\bage\b/, /\bborn\b/, /\bcaptain\b/, /\bcoach\b/, /\bvenue\b|\bstadium\b/, /\bumpire\b/,
];

export function buildFacts(card, meta, prevResult = null) {
  return {
    match: meta.title,
    teams: [meta.teamA, meta.teamB],
    overs_per_innings: meta.overs,
    game_number: card.game,
    status: card.complete ? 'complete' : card.innings.length ? `innings ${card.innings.length} in progress` : 'not started',
    innings: card.innings.map((i) => ({
      innings: i.innings,
      batting_team: i.battingTeam,
      bowling_team: i.bowlingTeam,
      score: `${i.runs}/${i.wickets}`,
      runs: i.runs,
      wickets: i.wickets,
      overs: i.overs,
      run_rate: i.runRate,
      fours: i.fours,
      sixes: i.sixes,
      extras: i.extras,
      batting: i.batting.map((b) => ({
        name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes,
        strike_rate: b.strikeRate, status: b.out ? b.howOut : 'not out',
      })),
      bowling: i.bowling.map((b) => ({ name: b.name, overs: b.overs, runs: b.runs, wickets: b.wickets, economy: b.economy })),
      fall_of_wickets: i.fallOfWickets.map((f) => ({ wicket: f.wicket, score: f.runs, overs: f.overs, player: f.player })),
      at_crease: i.complete ? [] : [i.striker, i.nonStriker].filter(Boolean),
      current_bowler: i.complete ? null : i.bowler,
      current_partnership: i.complete ? null : { runs: i.partnership.runs, balls: i.partnership.balls },
      runs_per_over: i.overRuns,
      complete: !!i.complete,
    })),
    target: card.target,
    runs_needed: card.runsNeeded,
    balls_left: card.ballsLeft,
    required_run_rate: card.requiredRunRate,
    result: card.result,
    previous_game_result: prevResult,
  };
}

const lastName = (n) => n.split(' ').slice(-1)[0].toLowerCase();
const firstName = (n) => n.split(' ')[0].toLowerCase();
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function findPlayer(q, card) {
  const names = new Set();
  for (const i of card.innings) {
    i.batting.forEach((b) => names.add(b.name));
    i.bowling.forEach((b) => names.add(b.name));
  }
  const words = new Set(q.split(/[^a-z]+/));
  for (const n of names) if (q.includes(n.toLowerCase())) return n;
  for (const n of names) if (words.has(lastName(n))) return n;
  for (const n of names) if (words.has(firstName(n))) return n;
  return null;
}

const NOT_NAMES = new Set(['who', 'what', 'how', 'is', 'are', 'the', 'team', 'they', 'he', 'she', 'it', 'anyone', 'anybody', 'somebody',
  'someone', 'everyone', 'nobody', 'their', 'his', 'her', 'this', 'that', 'there', 'which', 'batter', 'batsman', 'bowler', 'striker']);
// Title Case or generic cricket words are not people: "Who is the Top Scorer?", "has any bowler taken..."
const VOCAB = new Set(`a an and any all at been by did do does each ever every first for from had has have in many me most much my no not of off on one or our
  other per so some than then to was were will with you your when where why whom whose top leading highest lowest best worst least fewest more last latest current
  currently next previous second third final live now today total runs run scorer scorers score scored scoring rate required needed target chase wicket wickets
  batters batsmen bowlers bowling batting bat ball balls over overs four fours six sixes boundary boundaries dot dots extras extra wide wides ball byes bye leg
  no-ball partnership partnerships innings inning match game games side sides teams player players opener openers opening captain keeper fielder strike striker strikers
  non economy average maximum minimum most-expensive expensive fall man won win winning lost lose losing out got get take taken took make made hit bowl bowled
  duck ducks fifty fifties century centuries hundred half summary result status update tell give show please hi hello ok hey batting-order middle order tail tailender
  krikbuzz ai rr crr rrr nrr sr`.split(/\s+/));

/**
 * A person the fan named who is not in this match ("What did Virat Kohli score?").
 * Without this check the generic "score" rule would answer with the team score.
 */
export function unknownPlayer(question, card, meta) {
  const known = new Set();
  for (const i of card.innings) {
    i.batting.forEach((b) => b.name.toLowerCase().split(' ').forEach((w) => known.add(w)));
    i.bowling.forEach((b) => b.name.toLowerCase().split(' ').forEach((w) => known.add(w)));
  }
  for (const t of [meta?.teamA, meta?.teamB]) t?.toLowerCase().split(' ').forEach((w) => known.add(w));
  // the full squads, so a player who hasn't batted yet is still recognised
  for (const t of [meta?.teamA, meta?.teamB]) for (const p of (TEAMS[t] || [])) String(p.name || p).toLowerCase().split(' ').forEach((w) => known.add(w));
  const candidates = [];
  // Two or more capitalised words not at the start of a sentence: "Virat Kohli", "MS Dhoni"
  for (const m of question.matchAll(/(?<!^|[.?!]\s)\b([A-Z][a-zA-Z']+(?:\s+[A-Z][a-zA-Z']+)+)\b/g)) candidates.push(m[1]);
  // "did kohli score", "has bumrah taken", "how many runs did rohit sharma make"
  const m = question.toLowerCase().match(/\b(?:did|has|have|is|was)\s+([a-z']+(?:\s+[a-z']+)?)\s+(?:score|scored|make|made|take|taken|took|hit|bowl|bowled|get|got)\b/);
  if (m) candidates.push(m[1]);
  for (const c of candidates) {
    const person = c.replace(/'s\b/g, '').split(/\s+/).filter((w) => !NOT_NAMES.has(w.toLowerCase()) && !VOCAB.has(w.toLowerCase()));
    // "Rahul Dravid" is a stranger even though one of our players is called Rahul
    if (person.some((w) => !known.has(w.toLowerCase()))) return person.join(' ');
  }
  return null;
}

function allBatting(card) {
  return card.innings.flatMap((i) => i.batting.map((b) => ({ ...b, team: i.battingTeam })));
}
function allBowling(card) {
  return card.innings.flatMap((i) => i.bowling.map((b) => ({ ...b, team: i.bowlingTeam })));
}
function leaders(list, key) {
  if (!list.length) return [];
  const max = Math.max(...list.map((x) => x[key]));
  return max > 0 ? list.filter((x) => x[key] === max) : [];
}
const names = (arr) => arr.map((x) => `${x.name} (${x.team})`).join(' and ');

const total = (inn, from, to) => {
  let sum = 0;
  for (let o = from; o <= to; o++) sum += inn.overRuns[o] || 0;
  return sum;
};
const wicketsIn = (inn, from, to) => inn.fallOfWickets.filter((f) => {
  const [o, b] = f.overs.split('.').map(Number);
  const over = b === 0 ? o : o + 1; // "3.0" fell on the last ball of over 3
  return over >= from && over <= to;
}).length;
const wkts = (n) => (n ? plural(n, 'wicket') : 'no wickets');

/** Questions about one over or a span of overs. undefined = not that kind of question. */
function overAnswer(q, inn, player) {
  const done = Math.floor(inn.legalBalls / 6);
  const of = `${inn.battingTeam}${inn.battingTeam.endsWith('s') ? "'" : "'s"} innings`;
  const nth = q.match(/\bover (?:number |no )?(\d+)\b/) || q.match(/\b(\d+)(?:st|nd|rd|th) over\b/);
  const after = q.match(/\b(?:after|in the first|first) (\d+) overs?\b/);
  const lastN = q.match(/\b(?:last|previous|past) (\d+) overs\b/);
  const last = /\b(last|previous) over\b/.test(q);
  const now = /\b(this|current) over\b/.test(q);
  const which = /\bover\b/.test(q) && /(expensive|biggest|best|costliest|highest|most runs)/.test(q);
  const cheap = /\bover\b/.test(q) && /\b(cheapest|economical|tightest|fewest|lowest|least)\b/.test(q);
  if (!(nth || after || lastN || last || now || which || cheap)) return undefined;
  // "who bowled over 3", "what did Rao make in over 3": the scorecard has no per-over split by player
  if (player || (/\bwho\b/.test(q) && !which && !cheap)) return null;

  if (nth) {
    const n = Number(nth[1]);
    if (!(n in inn.overRuns)) return { intent: 'over', answer: `Over ${n} has not been bowled in ${of}.` };
    const partial = n > done;
    return { intent: 'over', answer: `Over ${n} of ${of}${partial ? ' so far' : ''}: ${plural(inn.overRuns[n], 'run')}, ${wkts(wicketsIn(inn, n, n))}.` };
  }
  if (after) {
    const n = Number(after[1]);
    if (n < 1 || n > done) return { intent: 'after_overs', answer: `${inn.battingTeam} have completed ${plural(done, 'over')}, not ${n}.` };
    return { intent: 'after_overs', answer: `After ${plural(n, 'over')} ${inn.battingTeam} were ${total(inn, 1, n)}/${wicketsIn(inn, 1, n)}.` };
  }
  if (lastN) {
    const n = Number(lastN[1]);
    if (n < 1 || n > done) return { intent: 'last_overs', answer: `${inn.battingTeam} have only completed ${plural(done, 'over')}.` };
    return { intent: 'last_overs', answer: `The last ${n} completed overs of ${of}: ${plural(total(inn, done - n + 1, done), 'run')}, ${wkts(wicketsIn(inn, done - n + 1, done))}.` };
  }
  if (last || !done) {
    if (!now && !done) return { intent: 'last_over', answer: `No over has been completed yet in ${of}.` };
    if (last) return { intent: 'last_over', answer: `The last completed over (over ${done} of ${of}): ${plural(inn.overRuns[done], 'run')}, ${wkts(wicketsIn(inn, done, done))}.` };
  }
  if (now) {
    const n = Math.max(...Object.keys(inn.overRuns).map(Number));
    return { intent: 'this_over', answer: `Over ${n} of ${of}${n > done ? ' so far' : ', just completed'}: ${plural(inn.overRuns[n], 'run')}, ${wkts(wicketsIn(inn, n, n))}.` };
  }
  const overs = Object.entries(inn.overRuns).filter(([o]) => Number(o) <= done);
  const pickRuns = (cheap ? Math.min : Math.max)(...overs.map(([, r]) => r));
  const at = overs.filter(([, r]) => r === pickRuns).map(([o]) => o);
  return {
    intent: cheap ? 'cheapest_over' : 'biggest_over',
    answer: `The ${cheap ? 'cheapest' : 'most expensive'} completed over${at.length > 1 ? 's' : ''} of ${of}: over ${at.join(' and ')}, ${plural(pickRuns, 'run')}${at.length > 1 ? ' each' : ''}.`,
  };
}

/** Deterministic answers for the common questions. Returns null when no rule matches. */
export function ruleAnswer(question, card, prevResult) {
  const q = ` ${question.toLowerCase().replace(/[?!.,]/g, ' ')} `;
  const cur = card.innings[card.innings.length - 1];
  if (!cur) return { intent: 'empty', answer: 'No balls have been bowled in this game yet.' };

  const player = findPlayer(q, card);

  // "... in the first innings" narrows the question to that innings
  const which = /\b(first|1st) innings\b|\binnings (1|one)\b/.test(q) ? 1 : /\b(second|2nd) innings\b|\binnings (2|two)\b/.test(q) ? 2 : 0;
  if (which && !card.innings[which - 1]) return { intent: 'innings', answer: 'The second innings has not started yet.' };
  const whole = card;
  if (which) card = { ...card, innings: [card.innings[which - 1]] };

  // roles we don't record: don't answer a question about "the opener" with the team's total
  if (!player && /\b(openers?|captain|keeper|fielder)\b/.test(q)) return null;

  const over = overAnswer(q, which ? card.innings[0] : cur, player);
  if (over !== undefined) return over;

  if (/who('s| is|s) (winning|ahead)|kaun jeet/.test(q)) {
    if (whole.result) return { intent: 'winning', answer: `${whole.result}.` };
    if (whole.innings.length < 2) return { intent: 'winning', answer: `It is too early to say: ${cur.battingTeam} are ${cur.runs}/${cur.wickets} (${cur.overs} ov) in the first innings.` };
    return { intent: 'winning', answer: `It is still open: ${cur.battingTeam} need ${whole.runsNeeded} from ${plural(whole.ballsLeft, 'ball')}, scoring at ${cur.runRate} with ${whole.requiredRunRate} required.` };
  }
  if (!player && /fift(y|ies)|half.?centur|centur|hundred|\b(50|100)\b/.test(q)) {
    const mark = /half.?centur|fift|\b50\b/.test(q) ? 50 : 100;
    const hit = allBatting(card).filter((b) => b.runs >= mark);
    return { intent: 'milestone', answer: hit.length ? `Yes: ${hit.map((b) => `${b.name} (${b.team}) ${b.runs}${b.out ? '' : '*'}`).join(', ')}.` : `No, nobody has reached ${mark} in this game.` };
  }
  if (!player && /\bducks?\b/.test(q)) {
    const d = allBatting(card).filter((b) => b.out && b.runs === 0);
    return { intent: 'ducks', answer: d.length ? `Out for a duck: ${names(d)}.` : 'Nobody has been out for a duck in this game.' };
  }
  if (!player && /\b(fewest|least|lowest) runs|\blowest scor/.test(q)) {
    const all = allBatting(card);
    const min = Math.min(...all.map((b) => b.runs));
    return { intent: 'fewest_runs', answer: `Fewest runs among those who have batted: ${names(all.filter((b) => b.runs === min))}, ${min}.` };
  }
  if (!player && /strike.?rate/.test(q) && /best|highest|top|who/.test(q)) {
    const top = leaders(allBatting(card).filter((b) => b.balls >= 5), 'strikeRate');
    return { intent: 'strike_rate', answer: top.length ? `Best strike rate (at least 5 balls faced): ${names(top)}, ${top[0].strikeRate}.` : 'Nobody has faced 5 balls and scored yet in this game.' };
  }
  if (!player && /econom/.test(q)) {
    const all = allBowling(card).filter((b) => b.legalBalls >= 6);
    if (!all.length) return { intent: 'economy', answer: 'No bowler has completed an over yet in this game.' };
    const min = Math.min(...all.map((b) => b.economy));
    return { intent: 'economy', answer: `Best economy (at least 1 over): ${names(all.filter((b) => b.economy === min))}, ${min} an over.` };
  }
  if (!player && /most boundaries/.test(q)) {
    const top = leaders(allBatting(card).map((b) => ({ ...b, boundaries: b.fours + b.sixes })), 'boundaries');
    return { intent: 'most_boundaries', answer: top.length ? `${names(top)}: ${top[0].boundaries === 1 ? '1 boundary' : `${top[0].boundaries} boundaries`}.` : 'No boundaries have been hit yet in this game.' };
  }
  if (!player && /dot.?balls?|\bdots\b/.test(q)) {
    return { intent: 'dots', answer: `${card.innings.map((i) => `${i.bowlingTeam} have bowled ${plural(i.bowling.reduce((s, b) => s + b.dots, 0), 'dot ball')}`).join('; ')}.` };
  }
  if (/(highest|biggest|best|largest|longest) (partnership|stand)/.test(q)) {
    const all = card.innings.flatMap((i) => [...i.fallOfWickets.map((f) => f.partnership), i.partnership].filter((p) => p?.batters).map((p) => ({ ...p, team: i.battingTeam })));
    const p = all.sort((a, b) => b.runs - a.runs)[0];
    return { intent: 'best_partnership', answer: `The biggest partnership is ${p.runs} off ${plural(p.balls, 'ball')} between ${p.batters.join(' and ')} (${p.team}).` };
  }

  if (/top scorer|top-scorer|highest scor|most runs|leading run|top bat|best bat|sabse (zyada|jyada) run/.test(q)) {
    const top = leaders(allBatting(card), 'runs');
    if (!top.length) return { intent: 'top_scorer', answer: 'Nobody has scored a run off the bat yet in this game.' };
    const b = top[0];
    return {
      intent: 'top_scorer',
      answer: top.length === 1
        ? `The top scorer is ${b.name} (${b.team}) with ${b.runs} off ${plural(b.balls, 'ball')}${b.out ? '' : ', not out'}.`
        : `${names(top)} are joint top scorers with ${b.runs} runs each.`,
    };
  }
  if (/most wickets|best bowl|top wicket|leading wicket|highest wicket|wicket.?taker|any (one|body|bowler).*wicket|anyone.*wicket|sabse (zyada|jyada) wicket/.test(q)) {
    const top = leaders(allBowling(card), 'wickets');
    if (!top.length) return { intent: 'top_bowler', answer: 'No bowler has taken a wicket yet in this game.' };
    const b = top[0];
    return {
      intent: 'top_bowler',
      answer: top.length === 1
        ? `${b.name} (${b.team}) has the most wickets: ${b.wickets} for ${b.runs} in ${b.overs} overs.`
        : `${names(top)} share the most wickets, ${b.wickets} each.`,
    };
  }
  if (/most sixes|most 6s/.test(q)) {
    const top = leaders(allBatting(card), 'sixes');
    return { intent: 'most_sixes', answer: top.length ? `${names(top)}: ${plural(top[0].sixes, 'six').replace('sixs', 'sixes')}.` : 'No sixes have been hit yet in this game.' };
  }
  if (/most fours|most 4s/.test(q)) {
    const top = leaders(allBatting(card), 'fours');
    return { intent: 'most_fours', answer: top.length ? `${names(top)}: ${plural(top[0].fours, 'four')}.` : 'No fours have been hit yet in this game.' };
  }

  if (player) {
    const bat = allBatting(card).find((b) => b.name === player);
    const bowl = allBowling(card).find((b) => b.name === player);
    const batLine = bat ? `${bat.runs} off ${plural(bat.balls, 'ball')} (${bat.fours}x4, ${bat.sixes}x6, SR ${bat.strikeRate}), ${bat.out ? bat.howOut : 'not out'}` : null;
    const bowlLine = bowl ? `${bowl.wickets}/${bowl.runs} in ${bowl.overs} overs (econ ${bowl.economy})` : null;
    if (/wicket|bowl|econ/.test(q) && bowlLine) return { intent: 'player_bowling', answer: `${player}: ${bowlLine}.` };
    if (/wicket|bowl|econ/.test(q) && !bowlLine) return { intent: 'player_bowling', answer: `${player} has not bowled in this game.` };
    if (/six/.test(q) && bat) return { intent: 'player_sixes', answer: `${player} has hit ${bat.sixes === 1 ? '1 six' : `${bat.sixes} sixes`}.` };
    if (/four/.test(q) && bat) return { intent: 'player_fours', answer: `${player} has hit ${plural(bat.fours, 'four')}.` };
    if (batLine || bowlLine) {
      return { intent: 'player', answer: `${player}: ${[batLine && `batting ${batLine}`, bowlLine && `bowling ${bowlLine}`].filter(Boolean).join('; ')}.` };
    }
    return { intent: 'player', answer: `${player} has not batted or bowled in this game yet.` };
  }

  if (/how many sixes|total sixes|number of sixes/.test(q)) {
    return { intent: 'sixes', answer: card.innings.map((i) => `${i.battingTeam}: ${i.sixes === 1 ? '1 six' : `${i.sixes} sixes`}`).join('; ') + '.' };
  }
  if (/how many fours|total fours|number of fours/.test(q)) {
    return { intent: 'fours', answer: card.innings.map((i) => `${i.battingTeam}: ${plural(i.fours, 'four')}`).join('; ') + '.' };
  }
  if (/extras|wides|no.?balls|byes/.test(q)) {
    return {
      intent: 'extras',
      answer: card.innings.map((i) => `${i.bowlingTeam} conceded ${i.extras.total} extras (${i.extras.wide} wd, ${i.extras.noball} nb, ${i.extras.bye} b, ${i.extras.legbye} lb)`).join('; ') + '.',
    };
  }
  if (/partnership/.test(q)) {
    if (cur.complete) return { intent: 'partnership', answer: 'There is no partnership in progress right now.' };
    if (!cur.striker || !cur.nonStriker) return { intent: 'partnership', answer: 'A wicket has just fallen, so the next partnership has not started yet.' };
    return { intent: 'partnership', answer: `${cur.striker} and ${cur.nonStriker} have added ${cur.partnership.runs} off ${plural(cur.partnership.balls, 'ball')}.` };
  }
  if (/last wicket|fall of wicket|who got out|latest wicket|recent wicket|dismiss/.test(q)) {
    const fow = card.innings.flatMap((i) => i.fallOfWickets.map((f) => ({ ...f, team: i.battingTeam })));
    if (!fow.length) return { intent: 'last_wicket', answer: 'No wickets have fallen yet in this game.' };
    const f = fow[fow.length - 1];
    return { intent: 'last_wicket', answer: `The last wicket was ${f.player} (${f.team}), out with the score on ${f.runs}/${f.wicket} in ${f.overs} overs.` };
  }
  if (/who.{0,6}(batting|on strike|at the crease)|at the crease|on strike|\bstriker\b|batsmen|batters/.test(q)) {
    if (cur.complete) return { intent: 'at_crease', answer: 'The innings is over, nobody is batting right now.' };
    if (!cur.striker || !cur.nonStriker) {
      const left = cur.batting.find((b) => b.name === (cur.striker || cur.nonStriker));
      return { intent: 'at_crease', answer: `${left.name} (${left.runs} off ${left.balls}) is at the crease; a new batter is coming in.` };
    }
    const s = cur.batting.find((b) => b.name === cur.striker);
    const ns = cur.batting.find((b) => b.name === cur.nonStriker);
    return { intent: 'at_crease', answer: `${cur.striker} is on strike (${s?.runs ?? 0} off ${s?.balls ?? 0}) with ${cur.nonStriker} (${ns?.runs ?? 0} off ${ns?.balls ?? 0}).` };
  }
  if (/who.{0,6}bowling|current bowler|bowling now/.test(q)) {
    const b = cur.bowling.find((x) => x.name === cur.bowler);
    return { intent: 'bowler', answer: `${cur.bowler} is bowling: ${b.wickets}/${b.runs} in ${b.overs} overs.` };
  }
  if (/who won|result|won the (match|game)/.test(q)) {
    if (card.result) return { intent: 'result', answer: `${card.result}.` };
    if (prevResult) return { intent: 'result', answer: `This game is still in progress. The previous game: ${prevResult}.` };
    return { intent: 'result', answer: 'The game is still in progress, there is no result yet.' };
  }
  if (/ahead|behind|on track|keep(ing)? up|up with the rate|of the rate/.test(q) && card.innings.length === 2 && !card.complete) {
    const diff = Math.round((cur.runRate - card.requiredRunRate) * 100) / 100;
    return {
      intent: 'chase_pace',
      answer: diff >= 0
        ? `Yes: ${cur.battingTeam} are scoring at ${cur.runRate} and need ${card.requiredRunRate} an over, so they are at or above the rate.`
        : `No: ${cur.battingTeam} are scoring at ${cur.runRate} but need ${card.requiredRunRate} an over from here.`,
    };
  }
  if (/required|need|target|chase|to win/.test(q)) {
    if (card.innings.length < 2) {
      return { intent: 'target', answer: cur.complete ? `The target is ${card.target}.` : `${cur.battingTeam} are batting first; there is no target yet.` };
    }
    if (card.complete) return { intent: 'target', answer: `The chase is over: ${card.result}.` };
    return {
      intent: 'target',
      answer: `${cur.battingTeam} need ${card.runsNeeded} from ${plural(card.ballsLeft, 'ball')} to win (target ${card.target}, required rate ${card.requiredRunRate}).`,
    };
  }
  if (/run rate|runrate|\brr\b|scoring rate/.test(q)) {
    return { intent: 'run_rate', answer: `${cur.battingTeam} are scoring at ${cur.runRate} an over (${cur.runs} in ${cur.overs} overs).` };
  }
  if (/\b(overs?|balls?) (are |is )?(still )?(left|remaining|remain)\b/.test(q)) {
    const left = card.oversPerInnings * 6 - cur.legalBalls;
    return { intent: 'balls_left', answer: `${plural(left, 'ball')} left in this innings.` };
  }
  // "fastest", "longest"... ask for something this rule can't give: better no answer than the team score
  if (/\b(fastest|slowest|quickest|longest|shortest|first|youngest|oldest|powerplay)\b/.test(q.replace(/\b(first|1st) innings\b/, ''))) return null;
  if (/score|kitn[aei]|how much|how many runs|how many wickets|what'?s happening|status|update|situation/.test(q)) {
    const parts = card.innings.map((i) => `${i.battingTeam} ${i.runs}/${i.wickets} (${i.overs} ov)`);
    let tail = '';
    if (which) tail = '';
    else if (card.result) tail = ` ${card.result}.`;
    else if (card.innings.length === 2) tail = ` Need ${card.runsNeeded} from ${plural(card.ballsLeft, 'ball')}.`;
    return { intent: 'score', answer: `${parts.join(', ')}.${tail}` };
  }
  return null;
}

const SYSTEM = `You answer fans' questions about ONE cricket match using ONLY the JSON FACTS provided.
Rules:
- Use only numbers and names that appear in FACTS. Never estimate, calculate new statistics, or guess.
- If FACTS do not contain the answer (predictions, other matches, careers, records, opinions), reply exactly: ${REFUSAL}
- Answer in one or two short sentences.`;

export async function askMatch({ question, card, meta, prevResult, llm }) {
  const q = String(question || '').trim();
  const lower = ` ${q.toLowerCase()} `;
  if (OUT_OF_SCOPE.some((re) => re.test(lower))) return { answer: REFUSAL, source: 'guard', grounded: true };

  const stranger = card.innings.length ? unknownPlayer(q, card, meta) : null;
  if (stranger) {
    return { answer: `${stranger} isn't playing in this match, so I have no data on them. Ask me about ${meta.teamA} or ${meta.teamB}.`, source: 'guard', grounded: true };
  }

  const rule = ruleAnswer(q, card, prevResult);
  if (rule) return { answer: rule.answer, source: 'data', intent: rule.intent, grounded: true };

  if (!llm?.available) return { answer: REFUSAL, source: 'guard', grounded: true };

  const facts = buildFacts(card, meta, prevResult);
  try {
    const raw = await llm.complete({
      system: SYSTEM,
      user: `FACTS:\n${JSON.stringify(facts)}\n\nQUESTION: ${q}`,
      maxTokens: 150,
      temperature: 0,
      timeoutMs: 5000,
    });
    const answer = oneLine(raw, 400);
    if (!answer || answer.includes("doesn't tell me that")) return { answer: REFUSAL, source: 'llm', grounded: true };
    // the same rule for people as for numbers: nobody outside the two squads
    if (unknownPlayer(`Answer: ${answer}`, card, meta)) return { answer: REFUSAL, source: 'llm-rejected', grounded: false };
    const check = checkGrounded(answer, facts, [q]);
    if (!check.ok) return { answer: REFUSAL, source: 'llm-rejected', grounded: false, unsupported: check.unsupported };
    return { answer, source: 'llm', grounded: true };
  } catch {
    return { answer: REFUSAL, source: 'guard', grounded: true };
  }
}
