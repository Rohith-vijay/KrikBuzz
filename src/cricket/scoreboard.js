/**
 * Pure scorecard maths. Everything the UI, the predictions engine and
 * "Ask the match" shows is derived from the stored balls by these functions,
 * so there is exactly one definition of "the score".
 *
 * Rules implemented:
 *  - overs count legal balls only (wides and no-balls do not advance the over)
 *  - wides/no-balls are charged to the bowler, byes/leg-byes are not
 *  - a ball faced by the batter is any delivery except a wide
 *  - run-outs are not credited to the bowler
 */

export const oversString = (legalBalls) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;

export const runRate = (runs, legalBalls) =>
  legalBalls === 0 ? 0 : Math.round((runs * 6 * 100) / legalBalls) / 100;

const BOWLER_CHARGED = new Set(['wide', 'noball']);
const NOT_BOWLER_WICKET = new Set(['run out']);

/**
 * Runs the batters physically ran on a delivery: an odd number changes the strike.
 * Boundaries are not run, and a plain wide is a penalty, not a run between the wickets.
 */
export function runsRan(b) {
  if (b.extraType === 'wide') return b.extras === 5 ? 0 : b.extras - 1;
  if (b.extraType === 'bye' || b.extraType === 'legbye') return b.extras;
  return b.batRuns === 4 || b.batRuns === 6 ? 0 : b.batRuns;
}

export function emptyInnings(innings, battingTeam, bowlingTeam) {
  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    extras: { wide: 0, noball: 0, bye: 0, legbye: 0, total: 0 },
    fours: 0,
    sixes: 0,
    batting: [],
    bowling: [],
    fallOfWickets: [],
    overRuns: {}, // over number -> runs in that over
    currentOver: [],
    striker: null,
    nonStriker: null,
    bowler: null,
    partnership: { runs: 0, balls: 0 },
    lastSeq: 0,
  };
}

/** Fold one ball into an innings summary (mutates `inn`). */
export function applyBall(inn, b) {
  const runs = b.batRuns + b.extras;
  inn.runs += runs;
  if (b.isLegal) inn.legalBalls += 1;
  if (b.extraType) {
    inn.extras[b.extraType] = (inn.extras[b.extraType] || 0) + b.extras;
    inn.extras.total += b.extras;
  }
  inn.overRuns[b.over] = (inn.overRuns[b.over] || 0) + runs;

  // batter
  let bat = inn.batting.find((x) => x.name === b.batter);
  if (!bat) {
    bat = { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null, strikeRate: 0 };
    inn.batting.push(bat);
  }
  if (!inn.batting.find((x) => x.name === b.nonStriker)) {
    inn.batting.push({ name: b.nonStriker, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, howOut: null, strikeRate: 0 });
  }
  bat.runs += b.batRuns;
  if (b.extraType !== 'wide') bat.balls += 1;
  if (b.batRuns === 4) { bat.fours += 1; inn.fours += 1; }
  if (b.batRuns === 6) { bat.sixes += 1; inn.sixes += 1; }
  bat.strikeRate = bat.balls ? Math.round((bat.runs * 10000) / bat.balls) / 100 : 0;

  // bowler
  let bowl = inn.bowling.find((x) => x.name === b.bowler);
  if (!bowl) {
    bowl = { name: b.bowler, legalBalls: 0, overs: '0.0', runs: 0, wickets: 0, economy: 0, dots: 0 };
    inn.bowling.push(bowl);
  }
  if (b.isLegal) bowl.legalBalls += 1;
  bowl.runs += b.batRuns + (BOWLER_CHARGED.has(b.extraType) ? b.extras : 0);
  if (b.isLegal && runs === 0) bowl.dots += 1;
  bowl.overs = oversString(bowl.legalBalls);
  bowl.economy = runRate(bowl.runs, bowl.legalBalls);

  inn.partnership.runs += runs;
  if (b.isLegal) inn.partnership.balls += 1;
  inn.partnership.batters = [b.batter, b.nonStriker];

  if (b.isWicket) {
    inn.wickets += 1;
    const outName = b.playerOut || b.batter;
    const outBat = inn.batting.find((x) => x.name === outName);
    if (outBat) {
      outBat.out = true;
      outBat.howOut = b.wicketKind === 'run out' ? 'run out' : `${b.wicketKind} b ${b.bowler}`;
    }
    if (!NOT_BOWLER_WICKET.has(b.wicketKind)) bowl.wickets += 1;
    inn.fallOfWickets.push({
      wicket: inn.wickets,
      runs: inn.runs,
      overs: oversString(inn.legalBalls),
      player: outName,
      seq: b.seq,
      partnership: inn.partnership,
    });
    inn.partnership = { runs: 0, balls: 0 };
  }

  // the current over strip resets when a new over starts
  if (inn.currentOver.length && inn.currentOver[0].over !== b.over) inn.currentOver = [];
  inn.currentOver.push({ seq: b.seq, over: b.over, label: ballLabel(b) });

  inn.overs = oversString(inn.legalBalls);
  inn.runRate = runRate(inn.runs, inn.legalBalls);
  // who is at the crease for the NEXT ball; null = that end is waiting for a new batter
  let ends = [b.batter, b.nonStriker];
  if (runsRan(b) % 2 === 1) ends.reverse();
  if (b.isWicket) ends = ends.map((n) => (n === (b.playerOut || b.batter) ? null : n));
  if (b.isLegal && inn.legalBalls % 6 === 0) ends.reverse();
  [inn.striker, inn.nonStriker] = ends;
  inn.bowler = b.bowler;
  inn.lastSeq = b.seq;
  return inn;
}

export function ballLabel(b) {
  if (b.isWicket) return 'W';
  const t = { wide: 'wd', noball: 'nb', bye: 'b', legbye: 'lb' }[b.extraType];
  if (t) {
    const n = b.extraType === 'noball' ? b.batRuns + b.extras : b.extras;
    return n > 1 ? `${n}${t}` : t;
  }
  return String(b.batRuns);
}

/**
 * Build the scorecard of one game (two innings) from its balls in seq order.
 * `meta` = { overs, teamA, teamB } of the match.
 */
export function buildScorecard(balls, meta) {
  const innings = [];
  for (const b of balls) {
    let inn = innings[b.innings - 1];
    if (!inn) inn = innings[b.innings - 1] = emptyInnings(b.innings, b.battingTeam, b.bowlingTeam);
    applyBall(inn, b);
  }
  const maxBalls = meta.overs * 6;
  const card = {
    game: balls.length ? balls[balls.length - 1].game : null,
    oversPerInnings: meta.overs,
    innings,
    currentInnings: innings.length || 1,
    target: null,
    requiredRunRate: null,
    runsNeeded: null,
    ballsLeft: null,
    result: null,
    complete: false,
  };
  const first = innings[0];
  const second = innings[1];
  if (first) {
    first.complete = !!second || first.wickets >= 10 || first.legalBalls >= maxBalls;
  }
  if (second) {
    card.target = first.runs + 1;
    card.runsNeeded = Math.max(0, card.target - second.runs);
    card.ballsLeft = maxBalls - second.legalBalls;
    card.requiredRunRate = card.ballsLeft > 0 ? runRate(card.runsNeeded, card.ballsLeft) : null;
    second.complete = second.runs >= card.target || second.wickets >= 10 || second.legalBalls >= maxBalls;
    if (second.complete) {
      card.complete = true;
      if (second.runs >= card.target) {
        card.result = `${second.battingTeam} won by ${10 - second.wickets} wicket${10 - second.wickets === 1 ? '' : 's'}`;
      } else if (second.runs === first.runs) {
        card.result = 'Match tied';
      } else {
        const by = first.runs - second.runs;
        card.result = `${first.battingTeam} won by ${by} run${by === 1 ? '' : 's'}`;
      }
    }
  } else if (first && first.complete) {
    card.target = first.runs + 1;
  }
  return card;
}

/** The compact score line that rides on every ball message. */
export function scoreLine(card) {
  const inn = card.innings[card.innings.length - 1];
  if (!inn) return null;
  return {
    game: card.game,
    innings: inn.innings,
    battingTeam: inn.battingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: inn.overs,
    legalBalls: inn.legalBalls,
    runRate: inn.runRate,
    target: card.target,
    runsNeeded: card.runsNeeded,
    requiredRunRate: card.requiredRunRate,
    result: card.result,
  };
}

/** Prediction buckets for runs in one over. */
export const BUCKETS = ['0-5', '6-10', '11+'];
export const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

/** 10 for the right bucket, 3 for the adjacent one, 0 otherwise. */
export function scorePrediction(bucket, actualRuns) {
  const diff = Math.abs(BUCKETS.indexOf(bucket) - BUCKETS.indexOf(bucketFor(actualRuns)));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}
