import { rowToBall, tx } from './db.js';
import { buildScorecard, scoreLine, scorePrediction } from './cricket/scoreboard.js';

/**
 * Data access + the cached scorecard of each match's current game.
 * The cache is refreshed from the database on read (one indexed MAX(seq)
 * lookup), so it is correct on every instance, leader or not.
 */
export class Store {
  constructor(db) {
    this.db = db;
    this.cards = new Map(); // matchId -> { game, lastSeq, balls[], card }
    this.prevResults = new Map(); // `${matchId}:${game}` -> result string (immutable once a game is over)
    this.lbCache = new Map(); // matchId -> { key, rows } invalidated whenever a new ball lands
    const p = (sql) => db.prepare(sql);
    this.q = {
      userByEmail: p('SELECT * FROM users WHERE email = ?'),
      userById: p('SELECT id, email, name, role, created_at FROM users WHERE id = ?'),
      insertUser: p('INSERT INTO users (email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?)'),
      setRole: p('UPDATE users SET role = ? WHERE id = ?'),
      setPassword: p('UPDATE users SET password_hash = ? WHERE id = ?'),

      match: p('SELECT * FROM matches WHERE id = ?'),
      matches: p('SELECT * FROM matches ORDER BY created_at'),
      insertMatch: p('INSERT OR IGNORE INTO matches (id, title, team_a, team_b, overs, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      setMatchStatus: p('UPDATE matches SET status = ? WHERE id = ?'),

      maxSeq: p('SELECT MAX(seq) AS seq FROM balls WHERE match_id = ?'),
      lastBall: p('SELECT seq, game FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1'),
      ballsSince: p('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
      gameBalls: p('SELECT * FROM balls WHERE match_id = ? AND game = ? ORDER BY seq'),
      gameBallsSince: p('SELECT * FROM balls WHERE match_id = ? AND game = ? AND seq > ? ORDER BY seq'),
      insertBall: p(`INSERT INTO balls (match_id, seq, game, innings, over_no, ball_in_over, batting_team, bowling_team,
        batter, non_striker, bowler, bat_runs, extras, extra_type, is_legal, is_wicket, wicket_kind, player_out,
        commentary, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
      setCommentary: p('UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?'),
      overStarted: p('SELECT 1 FROM balls WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ? LIMIT 1'),
      overRuns: p('SELECT COALESCE(SUM(bat_runs + extras), 0) AS runs FROM balls WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ?'),
      gameResult: p('SELECT summary FROM innings_summaries WHERE match_id = ? AND game = ? AND innings = 2'),

      insertPrediction: p(`INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      openPredictionsForOver: p(`SELECT id, bucket FROM predictions WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ? AND status = 'open'`),
      scorePrediction: p(`UPDATE predictions SET status = 'scored', actual_runs = ?, points = ? WHERE id = ?`),
      voidStale: p(`UPDATE predictions SET status = 'void' WHERE match_id = ? AND status = 'open'
        AND (game < ? OR (game = ? AND innings < ?) OR (game = ? AND innings = ? AND over_no < ?))`),
      voidRestOfInnings: p(`UPDATE predictions SET status = 'void' WHERE match_id = ? AND status = 'open' AND game = ? AND innings = ?`),
      distribution: p(`SELECT bucket, COUNT(*) AS n FROM predictions WHERE match_id = ? AND game = ? AND innings = ? AND over_no = ? GROUP BY bucket`),
      leaderboardRank: p(`SELECT * FROM (
          SELECT u.id AS user_id, u.name, SUM(p.points) AS points, COUNT(*) AS scored,
            SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exact,
            ROW_NUMBER() OVER (ORDER BY SUM(p.points) DESC, SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) DESC, MAX(p.id) ASC) AS rank
          FROM predictions p JOIN users u ON u.id = p.user_id
          WHERE p.match_id = ? AND p.status = 'scored' GROUP BY u.id
        ) WHERE user_id = ?`),
      myPredictions: p(`SELECT * FROM predictions WHERE match_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`),
      leaderboard: p(`SELECT u.id AS user_id, u.name, SUM(p.points) AS points, COUNT(*) AS scored,
          SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exact, MAX(p.id) AS last_id
        FROM predictions p JOIN users u ON u.id = p.user_id
        WHERE p.match_id = ? AND p.status = 'scored'
        GROUP BY u.id ORDER BY points DESC, exact DESC, last_id ASC LIMIT ?`),

      insertChat: p('INSERT INTO chat_messages (match_id, user_id, name, text, created_at) VALUES (?, ?, ?, ?, ?)'),
      chatHistory: p('SELECT * FROM chat_messages WHERE match_id = ? ORDER BY id DESC LIMIT ?'),

      upsertSummary: p(`INSERT OR REPLACE INTO innings_summaries (match_id, game, innings, summary, highlights, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`),
      summaries: p('SELECT * FROM innings_summaries WHERE match_id = ? AND game >= ? ORDER BY game, innings'),

      upsertPush: p('INSERT OR REPLACE INTO push_subscriptions (endpoint, match_id, subscription, created_at) VALUES (?, ?, ?, ?)'),
      deletePush: p('DELETE FROM push_subscriptions WHERE endpoint = ?'),
      pushForMatch: p('SELECT * FROM push_subscriptions WHERE match_id = ?'),
    };
  }

  // ---------- users ----------
  userByEmail(email) { return this.q.userByEmail.get(email); }
  userById(id) { return this.q.userById.get(id); }
  createUser({ email, passwordHash, name, role = 'fan' }) {
    const r = this.q.insertUser.run(email, passwordHash, name, role, Date.now());
    return this.userById(Number(r.lastInsertRowid));
  }

  // ---------- matches ----------
  match(id) {
    const m = this.q.match.get(id);
    return m && { id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, overs: m.overs, status: m.status, createdAt: m.created_at };
  }
  matches() { return this.q.matches.all().map((m) => this.match(m.id)); }
  ensureMatch({ id, title, teamA, teamB, overs }) {
    if (!this.q.match.get(id)) this.q.insertMatch.run(id, title, teamA, teamB, overs, 'live', Date.now());
    return this.match(id);
  }
  setMatchStatus(id, status) { this.q.setMatchStatus.run(status, id); }

  // ---------- balls ----------
  maxSeq(matchId) { return this.q.maxSeq.get(matchId)?.seq ?? 0; }
  ballsSince(matchId, since, limit = 10_000) {
    return this.q.ballsSince.all(matchId, since, limit).map(rowToBall);
  }
  gameBalls(matchId, game) { return this.q.gameBalls.all(matchId, game).map(rowToBall); }
  lastBall(matchId) { return this.q.lastBall.get(matchId); }

  /**
   * Insert one delivery and settle predictions in the SAME transaction.
   * The prediction insert also takes the write lock and checks for the over's
   * first ball, so "locked when the over starts" is exact, even across processes.
   */
  recordBall(ball, { overCompleted, inningsEnded }) {
    return tx(this.db, () => {
      this.q.insertBall.run(
        ball.matchId, ball.seq, ball.game, ball.innings, ball.over, ball.ballInOver, ball.battingTeam, ball.bowlingTeam,
        ball.batter, ball.nonStriker, ball.bowler, ball.batRuns, ball.extras, ball.extraType, ball.isLegal ? 1 : 0,
        ball.isWicket ? 1 : 0, ball.wicketKind, ball.playerOut, ball.commentary ?? null, ball.ts,
      );
      let scored = null;
      if (overCompleted) {
        const runs = this.q.overRuns.get(ball.matchId, ball.game, ball.innings, ball.over).runs;
        const open = this.q.openPredictionsForOver.all(ball.matchId, ball.game, ball.innings, ball.over);
        for (const p of open) this.q.scorePrediction.run(runs, scorePrediction(p.bucket, runs), p.id);
        scored = { innings: ball.innings, over: ball.over, runs, count: open.length };
      }
      if (inningsEnded) this.q.voidRestOfInnings.run(ball.matchId, ball.game, ball.innings);
      // anything still open for an over that is already past can never be scored
      this.q.voidStale.run(ball.matchId, ball.game, ball.game, ball.innings, ball.game, ball.innings, ball.over);
      return scored;
    });
  }

  setCommentary(matchId, seq, text) { this.q.setCommentary.run(text, matchId, seq); }

  /** Current game's scorecard, refreshed incrementally from the DB. */
  card(matchId) {
    const meta = this.match(matchId);
    if (!meta) return null;
    const last = this.lastBall(matchId);
    let c = this.cards.get(matchId);
    if (!last) {
      c = { game: 1, lastSeq: 0, balls: [], card: buildScorecard([], meta) };
      this.cards.set(matchId, c);
      return { meta, ...c };
    }
    if (!c || c.game !== last.game) {
      const balls = this.gameBalls(matchId, last.game);
      c = { game: last.game, lastSeq: last.seq, balls, card: buildScorecard(balls, meta) };
      this.cards.set(matchId, c);
    } else if (c.lastSeq !== last.seq) {
      c.balls.push(...this.q.gameBallsSince.all(matchId, c.game, c.lastSeq).map(rowToBall));
      c.lastSeq = last.seq;
      c.card = buildScorecard(c.balls, meta);
    }
    return { meta, ...c };
  }

  score(matchId) {
    const c = this.card(matchId);
    return c ? scoreLine(c.card) : null;
  }

  /**
   * Where the match is right now, for predictions:
   * { game, innings, lastOverStarted } of the innings about to be / being bowled.
   */
  livePosition(matchId) {
    const c = this.card(matchId);
    const { card } = c;
    if (!card.innings.length) return { game: c.game, innings: 1, lastOverStarted: 0, overs: c.meta.overs };
    if (card.complete) return { game: c.game + 1, innings: 1, lastOverStarted: 0, overs: c.meta.overs };
    const cur = card.innings[card.innings.length - 1];
    if (cur.complete) return { game: c.game, innings: cur.innings + 1, lastOverStarted: 0, overs: c.meta.overs };
    const lastBall = c.balls[c.balls.length - 1];
    return { game: c.game, innings: cur.innings, lastOverStarted: lastBall.over, overs: c.meta.overs, legalBalls: cur.legalBalls };
  }

  previousResult(matchId, game) {
    if (game <= 1) return null;
    const ck = `${matchId}:${game}`;
    if (this.prevResults.has(ck)) return this.prevResults.get(ck);
    const meta = this.match(matchId);
    const balls = this.gameBalls(matchId, game - 1);
    if (!balls.length) return null;
    const card = buildScorecard(balls, meta);
    const result = card.result || 'previous game was not completed';
    this.prevResults.set(ck, result);
    if (this.prevResults.size > 100) this.prevResults.delete(this.prevResults.keys().next().value);
    return result;
  }

  // ---------- predictions ----------
  /** Throws { status, error } on lock / duplicate. */
  createPrediction({ matchId, userId, game, innings, over, bucket }) {
    return tx(this.db, () => {
      if (this.q.overStarted.get(matchId, game, innings, over)) {
        throw Object.assign(new Error('Predictions for this over are locked: the over has started.'), { status: 423, code: 'locked' });
      }
      try {
        const r = this.q.insertPrediction.run(matchId, userId, game, innings, over, bucket, Date.now());
        return { id: Number(r.lastInsertRowid), matchId, game, innings, over, bucket, status: 'open', points: 0 };
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) {
          throw Object.assign(new Error('You have already predicted this over.'), { status: 409, code: 'duplicate' });
        }
        throw e;
      }
    });
  }

  myPredictions(matchId, userId, limit = 30) {
    return this.q.myPredictions.all(matchId, userId, limit).map((p) => ({
      id: p.id, game: p.game, innings: p.innings, over: p.over_no, bucket: p.bucket, status: p.status,
      actualRuns: p.actual_runs, points: p.points, createdAt: p.created_at,
    }));
  }

  leaderboard(matchId, limit = 50) {
    // the board only changes when an over is scored, i.e. when a ball lands: cache by (maxSeq, limit)
    const key = `${this.maxSeq(matchId)}:${limit}`;
    const hit = this.lbCache.get(matchId);
    if (hit?.key === key) return hit.rows;
    const rows = this.q.leaderboard.all(matchId, limit).map((r, i) => ({
      rank: i + 1, userId: r.user_id, name: r.name, points: r.points, predictions: r.scored, exact: r.exact,
    }));
    this.lbCache.set(matchId, { key, rows });
    return rows;
  }

  /** The fan's own row (same ordering as the board), or a zero row if nothing scored yet. */
  leaderboardRank(matchId, userId) {
    const r = this.q.leaderboardRank.get(matchId, userId);
    if (!r) return { rank: null, userId, points: 0, predictions: 0, exact: 0 };
    return { rank: r.rank, userId: r.user_id, name: r.name, points: r.points, predictions: r.scored, exact: r.exact };
  }

  /** How many fans picked each bucket for one over. */
  distribution(matchId, game, innings, over) {
    const out = { '0-5': 0, '6-10': 0, '11+': 0, total: 0 };
    for (const r of this.q.distribution.all(matchId, game, innings, over)) { out[r.bucket] = r.n; out.total += r.n; }
    return out;
  }

  // ---------- chat ----------
  addChat({ matchId, user, text }) {
    const ts = Date.now();
    const r = this.q.insertChat.run(matchId, user.id, user.name, text, ts);
    return { id: Number(r.lastInsertRowid), matchId, user: { id: user.id, name: user.name }, text, ts };
  }
  chatHistory(matchId, limit = 50) {
    return this.q.chatHistory.all(matchId, limit).reverse().map((m) => ({
      id: m.id, matchId: m.match_id, user: { id: m.user_id, name: m.name }, text: m.text, ts: m.created_at,
    }));
  }

  // ---------- summaries ----------
  saveSummary(matchId, game, innings, { summary, highlights }) {
    this.q.upsertSummary.run(matchId, game, innings, summary, JSON.stringify(highlights), Date.now());
  }
  summaries(matchId, sinceGame) {
    return this.q.summaries.all(matchId, sinceGame).map((s) => ({
      game: s.game, innings: s.innings, summary: s.summary, highlights: JSON.parse(s.highlights), ts: s.created_at,
    }));
  }

  // ---------- push ----------
  savePush(matchId, sub) { this.q.upsertPush.run(sub.endpoint, matchId, JSON.stringify(sub), Date.now()); }
  deletePush(endpoint) { this.q.deletePush.run(endpoint); }
  pushSubs(matchId) { return this.q.pushForMatch.all(matchId).map((r) => JSON.parse(r.subscription)); }
}
