# Krikbuzz Live

A real-time cricket match centre for phones. It has a live scoreboard, a ball-by-ball feed with AI commentary, next-over predictions with a live leaderboard, moderated fan chat and "Ask the match". A built-in simulator keeps a demo match (`id = demo`) live forever. It bowls one ball every 2.5 s, and the games loop.

- **Stack:** Node 22+ (24 recommended), Express 5, `ws`, SQLite (Node's built-in `node:sqlite`, WAL), optional Redis (ioredis), vanilla JS PWA (no build step).
- **LLM:** Gemini (`gemini-flash-lite-latest`), Groq or OpenRouter. With several keys it fails over between them inside one call; Groq (fast, small daily quota) is then kept for moderation and Ask, and commentary uses the others. **Without a key, everything still works** on deterministic paths: template commentary, a rule-based "Ask", and a word-list moderator.
- **Teams and players are fictional.**

```
npm install
cp .env.example .env      # optional: add GEMINI_API_KEY / GROQ_API_KEY (loaded automatically)
npm start                 # http://localhost:3000
npm test                  # 112 tests: unit, API contract, scale-out, regressions, and real-Chrome end-to-end
npm run test:e2e          # just the browser suite (uses your installed Chrome; set CHROME_PATH if needed)
npm run load -- http://localhost:3000 50 30    # 50 WebSocket fans for 30 s
```

## Test logins

| Role | Email | Password | Where |
|---|---|---|---|
| Fan | `fan@krikbuzz.dev` | `fan12345` | everywhere, including the live link (or sign up, it takes ten seconds) |
| Admin | `admin@krikbuzz.dev` | `admin12345` | local runs only |

An admin can pause the demo match, but it goes live again by itself after 60 s (`DEMO_AUTO_RESUME_MS`), and after any restart. With `NODE_ENV=production` (the Dockerfile sets it) the default admin password is never used: set `ADMIN_PASSWORD`, or a random one is generated in `DATA_DIR/.admin-password`. Set `JWT_SECRET` too (see `.env.example`).

## Feature status

| Brief | Status | Checked by |
|---|---|---|
| M1 Auth and roles | Done | contract tests, `check-live.js` |
| M2 Live feed and scoreboard | Done | unit, contract, `check-live.js` |
| M3 Realtime, reconnect replay | Done | contract, load test, `check-live.js` (50 fans) |
| M4 Predictions, leaderboard | Done | unit, contract (parallel submits), `check-live.js` |
| M5 Chat, rate limit, moderation | Done. Without an LLM key only the word list runs | unit, contract, `check-live.js` |
| M6 AI commentary, Ask | Done. Needs an LLM key for AI lines; without one they are templates | unit, contract, `check-live.js` |
| M7 Product quality | Done | real-Chrome tests, axe audit |
| G1 Two instances with Redis | Done, run with Docker on one machine, not on a cloud host | `test/scaleout.test.js` |
| G2 Innings summary | Done | unit tests |
| Bonus: wicket push, offline scorecard, voice Ask | Done. Push and voice need HTTPS and a supported browser | real-Chrome tests |

`node scripts/check-live.js <url>` tests a running deployment against the brief from the outside.

## AI usage log

AI coding tools were used throughout, as the rules allow. Commits written with Claude carry a `Co-Authored-By` line naming the model.

| Dates | Tool | Used for |
|---|---|---|
| 21 Dec | Claude Opus 5.5 | first version of the server, client, AI features, tests, Docker setup |
| 22 to 23 Dec | Claude Opus 5.6 | audit against the brief, bug fixes with a regression test each, scale-out tests, bonus features |
| 23 Dec | Claude Opus 5.6 | review against the official brief: demo match always live, commentary for API-only clients, masked abuse, fan login, `check-live.js`, `ARCHITECTURE.md` |

What went wrong with AI-written code, and how it was found, is in [docs/engineering-log.md](docs/engineering-log.md). Inside the product, the models are Gemini, Groq or OpenRouter (see *Stack*).

---

## Architecture

The full design and its trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

```
 phone (PWA)  ── REST /api/* ──▶  Express API ──▶ SQLite (users, balls, predictions, chat, summaries)
      ▲                              │  ▲
      └──── WS /ws?matchId&since ◀── Hub ◀── Bus (in-memory, or Redis pub/sub across instances)
                                         ▲
                       Simulator (leader only): generate → commit (ball + scoring, 1 tx) → publish
                                         └─ after publish, never blocking: AI commentary, innings summary, wicket push
```

| Module | What it does |
|---|---|
| `src/cricket/engine.js` | Pure ball generator + state machine (strike rotation, bowler rotation, innings/game end). `replayState()` rebuilds the exact state from stored balls after a restart. |
| `src/cricket/scoreboard.js` | **The single definition of the score**: runs, wickets, overs (legal balls only), run rate, batting/bowling cards, extras, fall of wickets, target and RRR. The browser imports the *same file* (`/shared/scoreboard.js`), so the client's scoreboard is correct to the ball without refetching. |
| `src/simulator.js` | One delivery every `BALL_INTERVAL_MS` (≤ 3 s). Commits the ball and settles that over's predictions in one transaction, then publishes. |
| `src/hub.js` | WebSocket fan-out with gap-free replay (below). It serialises each event once per instance, keeps the last 1,500 balls per match in memory so most reconnects never touch the DB, sends a 10 s app heartbeat, and drops clients that are 2 MB behind (they reconnect and replay). |
| `src/bus.js` | `LocalBus` (single process) or `RedisBus` (pub/sub + leader lock + shared rate limiter). |
| `src/ai/*` | LLM client (timeouts, concurrency cap, circuit breaker), commentary, moderation, Ask, innings summary, grounding guard. |
| `public/` | Mobile-first PWA: tabs (Live, Scorecard, Predict, Leaders, Chat, Ask), offline scorecard, wicket push, voice ask. |

### Data model (SQLite)

- `balls(match_id, seq PK, game, innings, over_no, ball_in_over, batter, non_striker, bowler, bat_runs, extras, extra_type, is_legal, is_wicket, wicket_kind, player_out, commentary, created_at)`. `seq` is a per-match integer that only goes up and is never reused, even across looped games.
- `predictions(... UNIQUE(match_id, user_id, game, innings, over_no), status open|scored|void, points)`.
- `users(email UNIQUE, password_hash bcrypt, role fan|admin)`, `chat_messages`, `innings_summaries`, `push_subscriptions`.

---

## API contract

All bodies are JSON. Auth is `Authorization: Bearer <token>` (HS256 JWT holding only the user id; **the role is re-read from the DB on every request**).

| Method & path | Auth | Notes |
|---|---|---|
| `GET /api/health` | – | `{ "status": "ok" }`. `/api/health/details` adds instance, leader, socket and LLM stats. |
| `POST /api/auth/signup` `{email,password,name}` | – | `201 {token,user}`. Role is always `fan` (a `role` in the body is ignored). 400 invalid, 409 duplicate. |
| `POST /api/auth/login` `{email,password}` | – | `200 {token,user}`, 401 on bad credentials (constant-time path for unknown emails). |
| `GET /api/auth/me` | fan | `{user}` |
| `GET /api/matches` | – | `{matches:[{id,title,teamA,teamB,overs,status,lastSeq,score}]}` |
| `GET /api/matches/:id` | – | `{match, lastSeq, firstSeq, score, scorecard, predictions:{game,currentInnings,currentOver,open:[{innings,over}]}, summaries, previousResult}` |
| `GET /api/matches/:id/balls?since=<seq>` | – | `{balls:[...]}`: every ball with `seq > since`, in order (`limit` ≤ 10000, `hasMore`). |
| `POST /api/matches/:id/predictions` `{innings, over, bucket}` | fan | `bucket` ∈ `0-5`, `6-10`, `11+`; `over` is 1-based. `201 {prediction, distribution}` (the fan split for that over). **423** over already started, **409** already predicted, 400 invalid or not the next over. |
| `GET /api/matches/:id/predictions/me` | fan | your predictions plus the open window |
| `GET /api/matches/:id/leaderboard` | optional | `{leaderboard:[{rank,userId,name,points,predictions,exact}]}`, plus `me` (your own rank, even outside the top 50) when signed in |
| `GET /api/matches/:id/chat` | – | last 50 messages |
| `POST /api/matches/:id/chat` `{text}` | fan | `201 {message}`, **429** over 5 msgs / 10 s (`Retry-After`), **422** blocked by moderation (`{reason}`) |
| `POST /api/matches/:id/ask` `{question}` | optional | `{answer, source: data\|llm\|guard, grounded, asOfSeq}` |
| `POST /api/matches/:id/simulate` `{action}` | **admin** | `start` (creates the match if new; `overs`, `title`), `pause`, `resume`, `step` (bowl one ball now), `speed` (`intervalMs` 100–3000), `stop`, `status`. 401 / 403 for others. |
| `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` | – | Web Push for wickets |

### WebSocket: `/ws?matchId=<id>&since=<seq>`

Messages are JSON with a `type`:

- `hello`: `{lastSeq, since, replaying, score}`, sent first. `truncated: true` means the client was more than `REPLAY_MAX_BALLS` (5,000, about 3.5 h) behind: the replay starts at `since + 1`, and `GET /balls?since=` has the rest.
- `ball`: the full delivery plus `seq` (increasing integer), `score` (score line after the ball), `ts` (server emit time), `overCompleted`, `inningsEnded`. Replayed balls also carry `replay: true`.
- `replay_done`: sent once every missed ball has been delivered.
- `commentary` `{seq, text, source}`: arrives after its ball. The feed never waits for the LLM.
- `heartbeat` every 10 s, so a paused match or innings break isn't mistaken for a dead socket.
- `over_scored` `{innings, over, runs, leaderboard}`, `summary` `{innings, summary, highlights[3], result}`, `chat` `{id, user, text, ts}`.

Without `since`, the client gets only live events from now on. With `since`, it gets every ball after that `seq` first.

---

## How the requirements are met

**M1 Auth & roles.** bcrypt (cost 10), JWT, role checked server-side from the DB, admin seeded from env. Signup and login are rate-limited per IP.

**M2 Live feed.** Every delivery is stored with `seq`. Overs count legal balls only: wides and no-balls don't advance the over, and byes and leg-byes aren't charged to the bowler. Unit tests check that a full simulated game's batting runs + extras equal the total, and so on.

**M3 Realtime.** See *Reconnect* below. Fan-out cost is one `JSON.stringify` per event per instance. Measured on a laptop: **1,000 concurrent sockets get every ball, p99 69 ms, max 75 ms**. With 50 sockets: p99 8 ms. Dropped clients that reconnect with `since` end up with a gap-free feed.

**M4 Predictions.** Open only for the next over, and locked the moment that over's first ball (legal or not) is committed. Locking is exact: the prediction insert runs `BEGIN IMMEDIATE` and checks for the over's first ball, while the ball insert and the scoring share one transaction, so the two can't interleave even across processes. A unique key gives one prediction per fan per over (8 parallel submits produce one row, which is tested). Scoring is 10 for the right bucket and 3 for the adjacent one, done in the same transaction as the over's last ball. Overs that are never bowled (all out, target reached) are voided. The leaderboard is pushed over the socket after every over.

**M5 Chat.** Sliding-window limit of 5 per 10 s per fan (Redis sorted set when scaled out). Moderation has two layers, a normalised word list (English plus Hinglish, catching leetspeak, letter stretching and spacing) and then an LLM classifier with a 3.5 s timeout. If the LLM is down, the word list alone decides. Blocked messages get **422** and are never stored or broadcast. Links are blocked.

**M6 AI.** (a) Commentary for every ball, generated *after* the ball is published. Every ball is stored with a template line, and an AI line replaces it. Balls less than 5 s apart share one LLM call to stay inside small quotas, and no calls are made when nobody is watching (no open socket, and no match read over the API in the last 30 s). A ball the AI missed (slow provider, quota) goes along with a later call and its line is then replaced, for up to the last 48 balls. The model sees only the balls' JSON, and output that mentions a number not in the ball is thrown away and replaced by a template line. (b) "Ask the match": see below.

**M7 Product quality.** Mobile-first layout with skeleton loading states, empty states ("Waiting for the first ball…", "No messages yet") and error states (retry, 422/429 messages, offline banner). It follows the WAI-ARIA tabs pattern with arrow, Home and End keys, has a skip link, visible focus and live regions. Wickets are announced assertively, there's an opt-in "read every ball" mode, and the predict box never steals focus. It respects `prefers-reduced-motion` and dark mode.

**G1 Scale-out.** `docker compose up --build` runs two app instances, Redis and nginx on :8080. One instance holds a Redis lock (`SET NX PX`, renewed every 3 s) and runs the simulator. If it dies, the other takes over within about 10 s and resumes the same game from the DB. Both hubs subscribe to the match channel. Admin commands sent to the non-leader are forwarded over the bus (`202`). `test/scaleout.test.js` runs two real instances through fan-out, shared rate limits, forwarded admin commands and a leader failover. That test uses a small in-test Redis server; the Docker setup was also run by hand with a real Redis 7 and nginx (50 fans gap-free, and a killed leader replaced in about 9 s).

**G2 Innings summary.** When an innings ends, code picks 3 highlights (top bat, best bowler, biggest over). The LLM may only reword the headline, and that text must pass the grounding check. The summary is saved and pushed as a `summary` event.

**Bonus.** Web Push wicket alerts (VAPID keys auto-generated, dead subscriptions pruned). Installable PWA whose service worker caches the app shell while the client keeps the current game's balls in `localStorage`, so the scorecard opens with no connection, labelled with the time it was saved. On iPhone and iPad, where alerts only work from the home screen, the alerts button says how to add it. Voice "Ask the match" uses the Web Speech API (en-IN) and reads the answer aloud.

---

## Walkthrough answers

### How does a reconnecting fan get the balls they missed?

1. The client keeps `lastSeq`, the highest `seq` it has applied, and persists it. On reconnect it opens `/ws?matchId=demo&since=<lastSeq>`, using exponential backoff with jitter. It also force-reconnects if no message arrives for 12 s, when the network comes back, and when the tab becomes visible.
2. The server adds the socket to the match room in **syncing** mode. Live events for that socket are buffered, not sent.
3. It reads `seq > since` (from memory if recent, else from the DB) and sends the balls in order, 500 at a time, waiting for a slow client to catch up before sending more. Balls are **committed before they are published**, so the DB is never behind the bus.
4. It flushes the buffer, **skipping any ball with `seq ≤ last sent`**, then switches the socket to live and sends `replay_done`.

The result: every ball arrives exactly once, in order, missed ones before live ones, without any locks. The client also drops duplicates by `seq` as a second line of defence. A contract test drops a client, lets about 6 balls pass, reconnects and checks the feed is contiguous with replayed balls before live ones. `GET /balls?since=` gives the same guarantee over HTTP.

### How do we stop the AI from inventing stats?

- **The model never computes.** Every number comes from SQL and `scoreboard.js`.
- **Ask the match is a pipeline:**
  1. An out-of-scope guard refuses predictions, careers, records, weather, other matches and similar. A **stranger guard** refuses named people who aren't in either squad ("What did Virat Kohli score?" gets "isn't playing in this match" instead of the team score).
  2. A deterministic intent engine answers the common questions (top scorer, most wickets, score, run rate, target and RRR, sixes and fours, extras, partnership, last wicket, who's batting or bowling, any player's figures) straight from the scorecard. These answers are exact, and the reply says `source: "data"`.
  3. Only questions outside those intents reach the LLM. It gets a FACTS JSON built from the DB and is told to refuse if the answer isn't in it.
  4. A **grounding check** extracts every number in the answer, as digits ("52.3") or words ("twelve"). If any of them isn't in FACTS or the question, the answer is replaced by the fixed refusal.
- **Commentary** sees only the ball's JSON and goes through the same check, falling back to a template.
- **One time budget per call, provider failover, and a circuit breaker per provider** mean a slow or failing LLM degrades to deterministic output and never stalls the feed. `/api/health/details` shows the chain, the failover count and the last error.

Unit tests feed a fake LLM made-up numbers ("averages 52.3", "141 kph") and check that they're rejected.

### What breaks first at 100,000 fans?

| # | What breaks | Why | Fix |
|---|---|---|---|
| 1 | **Fan-out on one Node process** | Each ball means 100k `send()` calls on one core, which costs roughly hundreds of ms of CPU per ball and blows the 1 s budget, plus about 100k sockets' worth of memory and file descriptors. | Run N hub instances (already supported via Redis) at about 10–20k sockets each, behind an L4 load balancer. Pub/sub load stays at one message per ball per instance. |
| 2 | **Reconnect storms** | After a deploy or a mobile-network blip, 100k clients ask for a replay at the same moment. | Already in place: each instance replays the last 1,500 balls from memory, and clients back off with jitter. Still needed: drain instances gradually on deploy, and cap how many replays run at once. |
| 3 | **Prediction burst before each over** | 100k inserts in about 15 s against SQLite's single writer. | Move to Postgres, or accept predictions into Redis (`HSETNX` per over, which keeps one per fan) and flush in batches. Lock and score from Redis, and keep the leaderboard in a Redis sorted set instead of `GROUP BY`. |
| 4 | **Chat and moderation** | 100k fans means thousands of messages a second: LLM cost and rate limits, and an unreadable stream. | Shard rooms, add slow mode, sample what each fan sees, moderate with a local classifier first and the LLM only for borderline messages. |
| 5 | **Ask the match** | LLM calls per question. | Deterministic answers are already free. Cache answers by (normalised question, `seq`) and keep the rate limits (already 20/min per signed-in fan, 120/min per IP for everyone else). |

Commentary doesn't grow with fans: about 12 LLM calls a minute, shared by everyone.

---

## Performance and edge cases

- **Replay from memory.** The hub keeps a contiguous window of the last 1,500 balls per match, with commentary filled in as it arrives. Older `since` values (or a fresh instance) fall back to paged DB reads. `/api/health/details` reports `replayMemory` and `replayDb`.
- **Long absences.** A client that was offline for more than 60 s re-fetches the current game over REST instead of replaying hundreds of balls one by one, then resumes with `since`. If the server's history is behind the client's (database reset), the client starts over from the server's state.
- **Client rendering.** A live ball prepends one feed row instead of re-rendering ~150. The scorecard only renders while its tab is open. The predict box never re-renders under the user's focus.
- **Caching and transport.** JSON responses over 1 KB are gzip-compressed. The leaderboard is cached until the next ball, and previous-game results are cached because they never change.
- **Simulator resilience.** If a ball write fails (for example, two leaders overlap during a failover), nothing is half-committed. The simulator resyncs from the DB and carries on. On graceful shutdown the Redis leader lock is released at once, so failover doesn't wait for the TTL.
- **Input hygiene.** Chat, names and questions are stripped of control, zero-width and bidi-override characters (so `chu\u200Btiya` is still caught). Invisible-only messages are rejected. Questions in any script are accepted. Admin `action` and `intervalMs` (100–3000) are validated.

- **Fingerprinted assets, no build step.** `src/assets.js` hashes `app.js`, `styles.css` and the shared scoreboard module. `index.html` (always `no-cache`) points at `?v=<hash>` URLs that are cached for a year (`immutable`), so repeat visits load the app from cache and a deploy is picked up on the next load. The shared module is `modulepreload`ed to cut the import waterfall. ETags give 304s.
- **Security headers.** CSP with no `unsafe-inline` scripts (the one inline theme snippet is allowed by its SHA-256), `frame-ancestors 'none'`, `object-src 'none'`, COOP/CORP, `Permissions-Policy` (microphone only, for voice Ask), and HSTS when served over HTTPS.
- **Real-user monitoring.** The client reports LCP, FCP, CLS, INP and TTFB, plus uncaught JS errors, via `sendBeacon` to `POST /api/telemetry`. `/api/health/details` shows p75 per metric.
- **Lighthouse** (localhost, v12): mobile Performance 98, Accessibility 100, Best Practices 100, SEO 100 (LCP 1.5 s, CLS 0). Desktop 100 in all four.

## UX

- **Match centre:** live score in the browser tab title, runs-per-over chart, fan split after you predict, your own leaderboard rank, share button (Web Share API, with a copy-link fallback), an install prompt (PWA), vibration on wickets.
- **Navigation:** every tab has a URL (`/#chat`, `/#predict`…) that opens it directly, and Back returns to the previous tab. Tabs follow the WAI-ARIA pattern (arrow keys, Home, End).
- **Theme:** follows the system, with a toggle that is remembered and applied before first paint (no flash).
- **Forms:** inline validation with `aria-invalid` and focus on the first problem, show/hide password, correct `autocomplete`, `inputmode` and `enterkeyhint`, and the password is cleared after sign-in. Chat shows a character counter and a "New messages" pill instead of yanking you down while you read.
- **Resilience:** the offline banner shows when the scorecard was saved and clears as soon as data flows again. An expired session says so. Toasts cap at three and dismiss on tap.
- **Accessibility:** axe-core finds no serious or critical issues on any panel in either theme. Text contrast passes WCAG AA, tap targets are 36 px or larger, and reduced motion is respected. The account button's accessible name starts with its visible text. Ball events are announced to screen readers.
- **Admin:** simulator controls in the UI (pause, resume, bowl one ball, speed), for admins only and still enforced on the server.

See [docs/ux-performance-checklist.md](docs/ux-performance-checklist.md) for the full checklist and where each item lives.

## Configuration

See `.env.example`. Key settings: `BALL_INTERVAL_MS` (default 2500, capped at 3000 by the admin `speed` action), `MATCH_OVERS` (default 10, a T10 demo so innings change often), `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY`, `REDIS_URL`, `REPLAY_MAX_BALLS`, `LLM_COMMENTARY_GAP_MS`, `ADMIN_EMAIL` / `ADMIN_PASSWORD`, `JWT_SECRET`.

## Tests

`npm test` runs 112 tests in about 20 seconds (files run in parallel).

- `test/regression.test.js`: one test per bug found in the pre-submission audit. See [docs/engineering-log.md](docs/engineering-log.md) for what broke and why.
- `test/scaleout.test.js`: two instances sharing one database over the Redis bus.

- `test/unit.cricket.test.js`: scoring rules, chase maths, prediction scoring, engine consistency over a full game, restart replay.
- `test/unit.ai.test.js`: grounding guard, commentary fallback, moderation (abuse caught, false positives such as "grapes" and "Dickson" allowed), Ask refusals, summary highlights, rate limiter.
- `test/contract.edge.test.js`: gzip, malformed input, chat sanitising, simulate validation, a second admin-created match, fan split and `me` rank, WS unknown match (4404), garbage or future `since`, memory replay with commentary, simulator recovery after a conflicting write, and a full restart on the same DB (seq continues, game resumes, DB replay).
- `test/unit.platform.test.js`: LLM failover inside one call, per-provider circuit breakers, the overall timeout and the concurrency cap (with a faked `fetch`); the stranger guard; chase pace; asset fingerprinting (import rewrite, CSP hash, change detection).
- `test/contract.web.test.js`: security headers on every response, CSP hash matches the inline script, `no-cache` index with hashed URLs and 304s, immutable assets, gzip, SPA routes vs real 404s, PWA and robots files, telemetry aggregation and validation, Ask refusing a stranger.
- `test/e2e.browser.test.js`: headless Chrome against a real server. Covers live streaming and the title score, keyboard tabs with deep links and Back, the theme toggle surviving a reload, sign-up validation, predicting with the fan split, voice Ask, wicket notifications, a cold offline start, chat counter, send and moderation, Ask, offline and recovery, mobile layout (no horizontal scroll, tap targets), an **axe-core audit of all six panels in both themes**, and zero JS errors or failed requests across the session.
- `test/contract.test.js`: boots the real server on a random port with a fast simulator and checks the whole API contract above, including WS replay and reconnect, 50-client fan-out within 1 s, prediction locking, scoring, duplicate and concurrent submits, chat 422/429, and admin-only simulate.
- `scripts/loadtest.js <url> <clients> <seconds>`: run against the live link. Reports per-ball latency and gaps, and reconnects 10% of clients mid-run.

## Deploy

`Dockerfile` (Node 24 alpine, data in `/data`), `render.yaml` (Render blueprint with a persistent disk) and `docker-compose.yml` (two instances, Redis and nginx). Any host that supports WebSockets and a persistent volume works. Behind a proxy, make sure the WebSocket `Upgrade` header is forwarded (see `deploy/nginx.conf`).
