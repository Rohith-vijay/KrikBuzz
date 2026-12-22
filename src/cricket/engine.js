/**
 * Ball-by-ball match engine. Two pure functions:
 *   nextDelivery(state, rng) -> the facts of the next delivery
 *   advance(state, delivery)  -> the state after it
 * Because `advance` is pure, the simulator can rebuild its exact state after a
 * restart by folding the stored balls of the current game.
 * Teams and players are fictional.
 */

import { runsRan } from './scoreboard.js';

export const TEAMS = {
  'Deccan Dynamos': [
    'Arjun Rao', 'Kabir Menon', 'Ishaan Verma', 'Rohan Pillai', 'Vikram Shetty', 'Aditya Nair',
    'Siddharth Joshi', 'Manav Kulkarni', 'Pranav Iyer', 'Harsh Bhatt', 'Yuvan Reddy',
  ],
  'Northern Strikers': [
    'Dev Malhotra', 'Aman Sandhu', 'Karan Gill', 'Nikhil Chauhan', 'Rahul Sehgal', 'Tanmay Bedi',
    'Varun Kapoor', 'Mohit Rana', 'Gaurav Thakur', 'Sahil Dhillon', 'Jatin Arora',
  ],
};
export const TEAM_NAMES = Object.keys(TEAMS);

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fresh state for innings `innings` of game `game`. */
export function startInnings(game, innings, overs, teams = TEAM_NAMES, target = null) {
  // odd games: team 0 bats first; even games: team 1 bats first
  const firstBat = game % 2 === 1 ? 0 : 1;
  const batIdx = innings === 1 ? firstBat : 1 - firstBat;
  const battingTeam = teams[batIdx];
  const bowlingTeam = teams[1 - batIdx];
  const xi = TEAMS[battingTeam];
  return {
    game,
    innings,
    overs,
    teams,
    battingTeam,
    bowlingTeam,
    striker: xi[0],
    nonStriker: xi[1],
    nextBatter: 2,
    legalBalls: 0,
    wickets: 0,
    runs: 0,
    freeHit: false, // the ball after a no-ball: only a run out can dismiss the batter
    target,
    firstInningsRuns: innings === 2 && target ? target - 1 : null,
  };
}

export function bowlerFor(state, overNo) {
  const attack = TEAMS[state.bowlingTeam].slice(-5);
  return attack[(overNo - 1) % attack.length];
}

const OUTCOMES = [
  // weight, kind, batRuns, extras, extraType, wicketKind
  [33, 'dot', 0, 0, null],
  [32, 'run', 1, 0, null],
  [8, 'run', 2, 0, null],
  [1, 'run', 3, 0, null],
  [11, 'run', 4, 0, null],
  [5, 'run', 6, 0, null],
  [2.5, 'wide', 0, 1, 'wide'],
  [0.3, 'wide', 0, 5, 'wide'],
  [1, 'noball', 1, 1, 'noball'],
  [0.4, 'noball', 4, 1, 'noball'],
  [1, 'legbye', 0, 1, 'legbye'],
  [0.4, 'bye', 0, 1, 'bye'],
  [2.2, 'wicket', 0, 0, null, 'bowled'],
  [2.4, 'wicket', 0, 0, null, 'caught'],
  [0.9, 'wicket', 0, 0, null, 'lbw'],
  [0.5, 'wicket', 0, 0, null, 'run out'],
];
const TOTAL = OUTCOMES.reduce((s, o) => s + o[0], 0);

export function nextDelivery(state, rng = Math.random) {
  let r = rng() * TOTAL;
  let o = OUTCOMES[0];
  for (const cand of OUTCOMES) {
    if ((r -= cand[0]) <= 0) { o = cand; break; }
  }
  // on a free hit, bowled / caught / lbw don't count: it is just a dot ball
  if (state.freeHit && o[1] === 'wicket' && o[5] !== 'run out') o = OUTCOMES[0];
  const [, kind, batRuns, extras, extraType, wicketKind] = o;
  const isLegal = extraType !== 'wide' && extraType !== 'noball';
  const overNo = Math.floor(state.legalBalls / 6) + 1;
  return {
    game: state.game,
    innings: state.innings,
    over: overNo,
    ballInOver: (state.legalBalls % 6) + (isLegal ? 1 : 0),
    battingTeam: state.battingTeam,
    bowlingTeam: state.bowlingTeam,
    batter: state.striker,
    nonStriker: state.nonStriker,
    bowler: bowlerFor(state, overNo),
    batRuns,
    extras,
    extraType,
    isLegal,
    isWicket: kind === 'wicket',
    wicketKind: wicketKind || null,
    playerOut: kind === 'wicket' ? state.striker : null,
  };
}

export function inningsOver(s) {
  return (
    s.wickets >= 10 ||
    s.legalBalls >= s.overs * 6 ||
    (s.innings === 2 && s.target != null && s.runs >= s.target)
  );
}

/**
 * Returns { state, inningsEnded, gameEnded, overCompleted }.
 * `state` is already the state for the *next* delivery (next innings/game if needed).
 */
export function advance(state, d) {
  const s = { ...state };
  s.runs += d.batRuns + d.extras;
  if (d.isLegal) s.legalBalls += 1;

  // a no-ball earns a free hit, and a wide doesn't use it up
  s.freeHit = d.extraType === 'noball' || (!!state.freeHit && !d.isLegal);

  // runs actually run between the wickets decide strike
  if (runsRan(d) % 2 === 1) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];

  if (d.isWicket) {
    s.wickets += 1;
    const xi = TEAMS[s.battingTeam];
    const incoming = s.wickets < 10 ? xi[s.nextBatter] : null;
    s.nextBatter += 1;
    if (d.playerOut === s.striker) s.striker = incoming;
    else s.nonStriker = incoming;
  }

  const overCompleted = d.isLegal && s.legalBalls % 6 === 0;
  const inningsEnded = inningsOver(s);
  if (overCompleted && !inningsEnded) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];

  if (!inningsEnded) return { state: s, inningsEnded: false, gameEnded: false, overCompleted };
  if (s.innings === 1) {
    return {
      state: startInnings(s.game, 2, s.overs, s.teams, s.runs + 1),
      inningsEnded: true,
      gameEnded: false,
      overCompleted: true,
      endedInnings: s,
    };
  }
  return {
    state: startInnings(s.game + 1, 1, s.overs, s.teams),
    inningsEnded: true,
    gameEnded: true,
    overCompleted: true,
    endedInnings: s,
  };
}

/** Rebuild the state for the next delivery from the stored balls of the latest game. */
export function replayState(lastGameBalls, overs, teams = TEAM_NAMES, fallbackGame = 1) {
  if (!lastGameBalls.length) return startInnings(fallbackGame, 1, overs, teams);
  let state = startInnings(lastGameBalls[0].game, 1, overs, teams);
  for (const b of lastGameBalls) {
    if (b.innings !== state.innings || b.game !== state.game) {
      // stored data and engine disagree (e.g. overs config changed): start fresh
      return startInnings(lastGameBalls[0].game + 1, 1, overs, teams);
    }
    state = advance(state, b).state;
  }
  return state;
}
