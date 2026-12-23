import { advance, nextDelivery, replayState, TEAM_NAMES } from './cricket/engine.js';
import { Commentator, templateCommentary } from './ai/commentary.js';
import { generateSummary } from './ai/summary.js';
import { buildScorecard } from './cricket/scoreboard.js';

const DEMO = 'demo';

/**
 * Drives one match: one delivery every `intervalMs`, forever (games loop).
 * The hot path per ball is: generate -> commit (ball + prediction scoring, one
 * transaction) -> publish. Commentary, summaries and push run afterwards and
 * can never delay the next ball or the fan-out.
 */
export class Simulator {
  constructor({ matchId, store, bus, llm, push, commentator, intervalMs, logger = console, rng = Math.random }) {
    Object.assign(this, { matchId, store, bus, llm, push, intervalMs, log: logger, rng });
    this.commentator = commentator || new Commentator(llm);
    this.running = false;
    this.paused = false;
    this.timer = null;
    this.ballsBowled = 0;
  }

  init() {
    const meta = this.store.match(this.matchId);
    const last = this.store.lastBall(this.matchId);
    const lastGameBalls = last ? this.store.gameBalls(this.matchId, last.game) : [];
    this.state = replayState(lastGameBalls, meta.overs, TEAM_NAMES, last ? last.game + 1 : 1);
    this.seq = this.store.maxSeq(this.matchId);
  }

  start() {
    if (this.running) { if (this.paused) this.resume(); return; }
    this.init();
    this.running = true;
    this.paused = false;
    this.nextAt = Date.now() + this.intervalMs;
    this.schedule();
    this.log.info?.(`simulator ${this.matchId}: game ${this.state.game}, innings ${this.state.innings}, from seq ${this.seq}`);
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  schedule() {
    clearTimeout(this.timer);
    if (!this.running || this.paused) return;
    const delay = Math.max(0, this.nextAt - Date.now());
    this.timer = setTimeout(() => {
      this.nextAt += this.intervalMs;
      // after a long stall (laptop sleep), don't burst: restart the cadence
      if (this.nextAt < Date.now()) this.nextAt = Date.now() + this.intervalMs;
      try { this.bowl(); } catch (e) { this.log.error?.('simulator error', e); }
      this.schedule();
    }, delay);
  }

  pause() { this.paused = true; clearTimeout(this.timer); }
  resume() {
    if (!this.running) return this.start();
    this.paused = false;
    this.nextAt = Date.now() + this.intervalMs;
    this.schedule();
  }
  setSpeed(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return;
    this.intervalMs = Math.max(100, Math.min(3000, Math.round(n)));
    this.nextAt = Date.now() + this.intervalMs;
    this.schedule();
  }

  status() {
    return {
      matchId: this.matchId, running: this.running, paused: this.paused, intervalMs: this.intervalMs,
      seq: this.seq, game: this.state?.game, innings: this.state?.innings, ballsBowled: this.ballsBowled,
    };
  }

  /** Bowl exactly one delivery. Returns the published ball message. */
  bowl() {
    if (!this.state) this.init();
    const d = nextDelivery(this.state, this.rng);
    const result = advance(this.state, d);
    const ball = { ...d, matchId: this.matchId, seq: this.seq + 1, ts: Date.now(), runs: d.batRuns + d.extras };
    // stored with the ball, so every ball has a line even if we crash before the AI one arrives
    ball.commentary = templateCommentary(ball);

    let scored;
    try {
      scored = this.store.recordBall(ball, result);
    } catch (e) {
      // e.g. a second leader wrote this seq during a failover, or the disk hiccuped:
      // nothing was committed (one transaction), so resync from the database and carry on.
      this.log.warn?.(`simulator ${this.matchId}: write failed at seq ${ball.seq} (${e.message}); resyncing from DB`);
      this.init();
      throw e;
    }
    this.seq = ball.seq;
    this.state = result.state;
    this.ballsBowled++;

    const score = this.store.score(this.matchId);
    const msg = { type: 'ball', ...ball, commentary: null, score, overCompleted: result.overCompleted, inningsEnded: result.inningsEnded };
    this.bus.publish(this.matchId, msg).catch((e) => this.log.error?.('publish failed', e));

    if (scored) {
      this.bus.publish(this.matchId, {
        type: 'over_scored', ...scored, game: ball.game, leaderboard: this.store.leaderboard(this.matchId, 20), ts: Date.now(),
      }).catch(() => {});
    }
    this.afterBall(msg, result, ball.commentary).catch((e) => this.log.error?.('afterBall', e));
    return msg;
  }

  /** Slow, optional work: never awaited by the ball loop. */
  async afterBall(msg, result, template) {
    const tasks = [this.commentate(msg, template)];
    if (msg.isWicket && this.push) tasks.push(this.push.notifyWicket(this.matchId, msg, template));
    if (result.inningsEnded) tasks.push(this.summarise(msg));
    await Promise.allSettled(tasks);
  }

  async commentate(msg, template) {
    const show = ({ text, source }) => {
      if (text !== template) this.store.setCommentary(this.matchId, msg.seq, text);
      return this.bus.publish(this.matchId, { type: 'commentary', matchId: this.matchId, seq: msg.seq, text, source, ts: Date.now() });
    };
    const late = (line) => { try { show(line).catch(() => {}); } catch (e) { this.log.warn?.(`late commentary: ${e.message}`); } };
    await show(await this.commentator.line(msg, template, late));
  }

  async summarise(msg) {
    const c = this.store.card(this.matchId);
    // the card may already show the next game's first ball; rebuild the game we just ended
    const balls = c.game === msg.game ? c.balls : this.store.gameBalls(this.matchId, msg.game);
    const card = buildScorecard(balls, c.meta);
    const inn = card.innings[msg.innings - 1];
    if (!inn) return;
    const s = await generateSummary(this.llm, inn, card);
    this.store.saveSummary(this.matchId, msg.game, msg.innings, s);
    await this.bus.publish(this.matchId, {
      type: 'summary', matchId: this.matchId, game: msg.game, innings: msg.innings, summary: s.summary,
      highlights: s.highlights, result: card.result, source: s.source, ts: Date.now(),
    });
  }
}

/** Owns all simulators on the leader instance; handles admin control messages. */
export class SimulatorManager {
  constructor(deps) {
    this.deps = deps;
    this.sims = new Map();
    this.leader = false;
    this.resumeTimer = null;
  }

  get(matchId) { return this.sims.get(matchId); }

  ensure(matchId) {
    let sim = this.sims.get(matchId);
    if (!sim) {
      sim = new Simulator({ ...this.deps, matchId, intervalMs: this.deps.intervalMs });
      this.sims.set(matchId, sim);
    }
    return sim;
  }

  startAll() {
    this.leader = true;
    // the demo match is always live, even if an admin stopped it before a restart
    if (this.deps.demoAutoResumeMs && this.deps.store.match(DEMO)) this.deps.store.setMatchStatus(DEMO, 'live');
    for (const m of this.deps.store.matches()) if (m.status === 'live') this.ensure(m.id).start();
  }

  stopAll() {
    this.leader = false;
    clearTimeout(this.resumeTimer);
    for (const s of this.sims.values()) s.stop();
    this.sims.clear();
  }

  /** An admin may hold the demo match for a moment, never switch it off for everyone. */
  resumeDemoLater() {
    clearTimeout(this.resumeTimer);
    if (!this.deps.demoAutoResumeMs) return;
    this.resumeTimer = setTimeout(() => {
      try { this.control(DEMO, { action: 'start' }); } catch (e) { this.deps.logger?.error?.('demo resume failed', e.message); }
    }, this.deps.demoAutoResumeMs);
    this.resumeTimer.unref?.();
  }

  control(matchId, { action = 'start', intervalMs } = {}) {
    const sim = this.ensure(matchId);
    switch (action) {
      case 'start': sim.start(); this.deps.store.setMatchStatus(matchId, 'live'); break;
      case 'pause': sim.pause(); break;
      case 'resume': sim.resume(); break;
      case 'stop': sim.stop(); this.deps.store.setMatchStatus(matchId, 'paused'); break;
      case 'step': {
        const ball = sim.bowl();
        return { ...sim.status(), ball };
      }
      case 'speed': sim.setSpeed(Number(intervalMs)); break;
      case 'status': break;
      default: throw Object.assign(new Error(`unknown action ${action}`), { status: 400 });
    }
    if (matchId === DEMO) {
      if (action === 'pause' || action === 'stop') this.resumeDemoLater();
      else if (action === 'start' || action === 'resume') clearTimeout(this.resumeTimer);
    }
    if (intervalMs && action !== 'speed') sim.setSpeed(Number(intervalMs));
    return sim.status();
  }
}
