import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

/** Read a generated secret, creating it on first start. Safe when two instances share the disk and start together. */
export function persisted(file, create) {
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, create(), { mode: 0o600 });
    // a hard link appears complete or not at all, and fails if the other instance was first
    try { fs.linkSync(tmp, file); } catch (e) {
      if (e.code !== 'EEXIST') fs.copyFileSync(tmp, file); // a disk without hard links
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  return fs.readFileSync(file, 'utf8').trim();
}

/**
 * All configuration comes from environment variables so the same build runs
 * locally, in tests (fast simulator, temp DB) and behind a load balancer.
 */
export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const dataDir = path.resolve(env.DATA_DIR || './data');
  fs.mkdirSync(dataDir, { recursive: true });

  // A JWT secret must survive restarts, otherwise every token dies on deploy.
  let jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) jwtSecret = persisted(path.join(dataDir, '.jwt-secret'), () => crypto.randomBytes(48).toString('hex'));

  // The default admin password is printed in the README, so production never uses it:
  // without ADMIN_PASSWORD a random one is generated once and kept next to the database.
  let adminPassword = env.ADMIN_PASSWORD;
  const production = env.NODE_ENV === 'production';
  if (!adminPassword && production) {
    const f = path.join(dataDir, '.admin-password');
    adminPassword = persisted(f, () => {
      console.warn(`ADMIN_PASSWORD is not set: generated one, saved in ${f}`);
      return crypto.randomBytes(18).toString('base64url');
    });
  }

  return {
    port: int(env.PORT, 3000),
    dataDir,
    dbPath: env.DB_PATH || path.join(dataDir, 'krikbuzz.db'),
    jwtSecret,
    jwtTtl: env.JWT_TTL || '7d',
    adminEmail: (env.ADMIN_EMAIL || 'admin@krikbuzz.dev').toLowerCase(),
    adminPassword: adminPassword || 'admin12345',
    adminPasswordManaged: !!adminPassword, // set by the operator: keep the stored hash in step with it
    ballIntervalMs: int(env.BALL_INTERVAL_MS, 2500),
    matchOvers: int(env.MATCH_OVERS, 10),
    autoStartDemo: env.AUTO_START_DEMO !== 'false',
    demoAutoResumeMs: int(env.DEMO_AUTO_RESUME_MS, 60_000), // 0 = an admin pause lasts until resumed
    // a shared fan login for reviewers; it has no more rights than any sign-up
    demoFanEmail: (env.DEMO_FAN_EMAIL || 'fan@krikbuzz.dev').toLowerCase(),
    demoFanPassword: env.DEMO_FAN_PASSWORD ?? 'fan12345', // empty = do not create it
    replayMax: int(env.REPLAY_MAX_BALLS, 5000),
    redisUrl: env.REDIS_URL || '',
    instanceId: env.INSTANCE_ID || `${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
    authLimitPerMin: int(env.AUTH_LIMIT_PER_MIN, 100),
    chatLimit: int(env.CHAT_LIMIT, 5),
    chatWindowMs: int(env.CHAT_WINDOW_MS, 10_000),
    llm: {
      provider: (env.LLM_PROVIDER || '').toLowerCase(),
      groqKey: env.GROQ_API_KEY || '',
      geminiKey: env.GEMINI_API_KEY || '',
      openrouterKey: env.OPENROUTER_API_KEY || '',
      model: env.LLM_MODEL || '',
      timeoutMs: int(env.LLM_TIMEOUT_MS, 4000),
      commentaryGapMs: int(env.LLM_COMMENTARY_GAP_MS, 5000),
      disabled: env.LLM_DISABLED === 'true',
    },
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY || '',
      privateKey: env.VAPID_PRIVATE_KEY || '',
      subject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.dev',
    },
    logLevel: env.LOG_LEVEL || 'info',
  };
}
