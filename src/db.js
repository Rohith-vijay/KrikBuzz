import { DatabaseSync } from 'node:sqlite';

/**
 * SQLite (WAL) via Node's built-in driver: zero native deps, durable on disk,
 * and safe for two processes on the same host (the 2-instance Redis demo).
 * Every query goes through prepared statements; nothing is string-built.
 */
export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  // two instances starting together on a new disk: SQLite does not wait its busy timeout for
  // the switch to WAL, so wait here
  for (let tries = 0; ; tries++) {
    try { db.exec('PRAGMA journal_mode = WAL'); break; } catch (e) {
      if (!/locked|busy/i.test(e.message) || tries >= 100) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      overs INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      created_at INTEGER NOT NULL
    );

    -- One row per delivery. (match_id, seq) is the global order fans replay by.
    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL REFERENCES matches(id),
      seq INTEGER NOT NULL,
      game INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_no INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      batting_team TEXT NOT NULL,
      bowling_team TEXT NOT NULL,
      batter TEXT NOT NULL,
      non_striker TEXT NOT NULL,
      bowler TEXT NOT NULL,
      bat_runs INTEGER NOT NULL,
      extras INTEGER NOT NULL,
      extra_type TEXT,
      is_legal INTEGER NOT NULL,
      is_wicket INTEGER NOT NULL,
      wicket_kind TEXT,
      player_out TEXT,
      commentary TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (match_id, seq)
    );
    CREATE INDEX IF NOT EXISTS balls_game ON balls(match_id, game, innings, over_no);

    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      game INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_no INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','scored','void')),
      actual_runs INTEGER,
      points INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE (match_id, user_id, game, innings, over_no)
    );
    CREATE INDEX IF NOT EXISTS predictions_over ON predictions(match_id, game, innings, over_no);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_match ON chat_messages(match_id, id);

    CREATE TABLE IF NOT EXISTS innings_summaries (
      match_id TEXT NOT NULL,
      game INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      summary TEXT NOT NULL,
      highlights TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (match_id, game, innings)
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      subscription TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

/** Run fn inside BEGIN IMMEDIATE so check-then-write is atomic across processes. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function rowToBall(r) {
  return {
    matchId: r.match_id,
    seq: r.seq,
    game: r.game,
    innings: r.innings,
    over: r.over_no,
    ballInOver: r.ball_in_over,
    battingTeam: r.batting_team,
    bowlingTeam: r.bowling_team,
    batter: r.batter,
    nonStriker: r.non_striker,
    bowler: r.bowler,
    batRuns: r.bat_runs,
    extras: r.extras,
    extraType: r.extra_type,
    runs: r.bat_runs + r.extras,
    isLegal: !!r.is_legal,
    isWicket: !!r.is_wicket,
    wicketKind: r.wicket_kind,
    playerOut: r.player_out,
    commentary: r.commentary,
    ts: r.created_at,
  };
}
