import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Store } from './store.js';
import { LocalBus, RedisBus } from './bus.js';
import { makeAuth, MemoryLimiter } from './auth.js';
import { LLM } from './ai/llm.js';
import { SimulatorManager } from './simulator.js';
import { Hub } from './hub.js';
import { Commentator } from './ai/commentary.js';
import { Push } from './push.js';
import { createApp } from './app.js';
import { TEAM_NAMES } from './cricket/engine.js';

const makeLogger = (level) => ({
  info: (...a) => level !== 'silent' && console.log(...a),
  warn: (...a) => level !== 'silent' && console.warn(...a),
  error: (...a) => console.error(...a),
});

/** Boot everything; returns handles so tests can run the real server in-process. */
export async function startServer(overrides = {}) {
  const cfg = loadConfig(overrides);
  const log = makeLogger(cfg.logLevel);
  const db = openDb(cfg.dbPath);
  const store = new Store(db);

  const bus = cfg.redisUrl ? new RedisBus(cfg.redisUrl, cfg.instanceId, log) : new LocalBus();
  await bus.start();
  const limiter = cfg.redisUrl ? bus : new MemoryLimiter();

  const auth = makeAuth({ store, cfg });
  await auth.seedAdmin();
  await auth.seedDemoFan();
  const llm = new LLM(cfg.llm, log);
  const push = new Push({ cfg, store, logger: log });

  store.ensureMatch({
    id: 'demo',
    title: `${TEAM_NAMES[0]} vs ${TEAM_NAMES[1]}`,
    teamA: TEAM_NAMES[0],
    teamB: TEAM_NAMES[1],
    overs: cfg.matchOvers,
  });

  // AI commentary is only worth its quota when someone is watching: a socket is open, or a
  // client read a match over REST in the last 30 s. With Redis the fans may be on another
  // instance, so there it always runs.
  let lastRead = 0;
  const commentator = new Commentator(llm, {
    gapMs: cfg.llm.commentaryGapMs,
    hasAudience: () => bus.kind !== 'local' || hub.stats.connections > 0 || Date.now() - lastRead < 30_000,
  });
  const sims = new SimulatorManager({ store, bus, llm, push, commentator, intervalMs: cfg.ballIntervalMs, demoAutoResumeMs: cfg.demoAutoResumeMs, logger: log });
  const server = http.createServer();
  const hub = new Hub({ server, store, bus, logger: log, replayMax: cfg.replayMax });
  const app = createApp({ cfg, store, bus, auth, llm, sims, push, limiter, hub, onMatchRead: () => { lastRead = Date.now(); } });
  server.on('request', app);

  // admin commands sent to a non-leader instance arrive over the bus
  bus.on('message', (matchId, msg) => {
    if (msg.type === 'control' && sims.leader) {
      try { sims.control(matchId, msg); } catch (e) { log.error('control failed', e.message); }
    }
  });

  // leader election: exactly one instance runs the simulators
  let leaderTimer = null;
  if (cfg.autoStartDemo) {
    const elect = async () => {
      try {
        const isLeader = await bus.acquireLeadership();
        if (isLeader && !sims.leader) { log.info(`[${cfg.instanceId}] is simulator leader`); sims.startAll(); }
        if (!isLeader && sims.leader) { log.warn(`[${cfg.instanceId}] lost leadership`); sims.stopAll(); }
      } catch (e) {
        log.error('leader election failed', e.message);
      }
    };
    await elect();
    if (bus.kind === 'redis') leaderTimer = setInterval(elect, 3000);
  } else {
    sims.leader = bus.kind === 'local';
  }

  await new Promise((resolve) => server.listen(cfg.port, resolve));
  const port = server.address().port;
  log.info(`Krikbuzz Live on http://localhost:${port}  (bus=${bus.kind}, llm=${llm.info.provider}, ball every ${cfg.ballIntervalMs}ms)`);

  const close = async () => {
    clearInterval(leaderTimer);
    const wasLeader = sims.leader;
    sims.stopAll();
    if (wasLeader) await bus.releaseLeadership().catch(() => {});
    hub.close();
    await new Promise((r) => {
      server.close(r);
      setTimeout(() => server.closeAllConnections(), 2000).unref(); // don't let one stuck request block a deploy
    });
    await bus.close();
    db.close();
  };
  return { cfg, server, port, store, bus, sims, hub, llm, close };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // a bug in one background task must not end the match for everyone
  process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));
  const handle = await startServer();
  const shutdown = async () => { await handle.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
