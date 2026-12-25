# Architecture

How Krikbuzz Live is built, and why. The [README](README.md) has the API contract and setup; [docs/engineering-log.md](docs/engineering-log.md) lists what broke and how it was fixed.

**Live:** https://krikbuzz-live-phy4.onrender.com

## The idea in one paragraph

A simulator bowls a ball every 2.5 seconds. Each ball gets the next number in a sequence (`seq`), is **saved first, and only then sent** to fans over WebSocket. Because every ball is numbered and already saved when it is sent, a fan who loses connection can say "I have everything up to 41" and get 42 onwards with no gaps. Anything slow, such as AI, runs after the ball has gone out, so it can never delay the match.

## System overview

```mermaid
flowchart LR
  subgraph Browser["Phone browser (PWA)"]
    UI["app.js"]
    SW["sw.js: app shell, push"]
  end
  subgraph Server["Node.js process"]
    API["Express REST API"]
    HUB["WebSocket hub"]
    SIM["Simulator"]
    AI["AI layer"]
    BUS["Bus: in memory, or Redis"]
  end
  DB[("SQLite")]
  LLM["Groq / Gemini"]
  PUSH["Browser push service"]

  UI -- "REST" --> API
  HUB -- "live events" --> UI
  API --> DB
  API --> AI
  API -- "chat" --> BUS
  SIM -- "1. save" --> DB
  SIM -- "2. publish" --> BUS
  BUS --> HUB
  HUB -- "missed balls" --> DB
  SIM -. "3. afterwards" .-> AI
  AI --> LLM
  SIM -. "wickets" .-> PUSH
  PUSH --> SW
```

## Where things live

| Part | Files | Job |
|---|---|---|
| Start-up | `src/server.js`, `src/config.js` | Wires everything together, picks the leader, shuts down cleanly |
| REST API | `src/app.js`, `src/auth.js` | Routes, validation, rate limits, security headers, sign-in and roles |
| Storage | `src/db.js`, `src/store.js` | Tables, and every query in one place |
| Cricket | `src/cricket/engine.js`, `src/cricket/scoreboard.js` | Bowls a ball and applies the rules; turns a list of balls into a scorecard |
| Match loop | `src/simulator.js` | One ball per tick: save, publish, then the slow work |
| Realtime | `src/hub.js`, `src/bus.js` | Sends events to fans, replays missed balls, links several servers |
| AI | `src/ai/*` | Commentary, moderation, Ask, innings summary, number checking |
| Alerts | `src/push.js` | Wicket notifications |
| Frontend | `public/app.js`, `public/sw.js`, `public/styles.css` | The app itself, offline support |

## Life of one ball

```mermaid
sequenceDiagram
  participant S as Simulator
  participant D as SQLite
  participant B as Bus
  participant H as Hub
  participant F as Fans
  participant A as AI
  S->>S: generate a ball, apply the rules
  S->>D: one transaction: ball + prediction scoring
  S->>B: publish "ball"
  B->>H: ball
  H->>F: turned into JSON once, sent to everyone
  S-->>A: ask for commentary (nothing waits for it)
  A-->>B: "commentary" for that seq
  B-->>F: replaces the template line
```

1. `engine.js` produces the delivery from the current state: striker, bowler, free hit, balls left.
2. `store.recordBall()` saves the ball. If it ended an over, the predictions for that over are scored **in the same transaction**, so a crash can never leave a ball saved but its predictions unscored.
3. The ball is published. The hub turns it into JSON once and sends the same text to every fan.
4. Commentary, summaries and wicket alerts run afterwards. If they fail, the ball keeps its template line.

If the save fails, nothing is published. The simulator rebuilds its state from the database and carries on.

## Reconnecting without losing a ball

The hard case is a ball bowled *while* the server is still replaying old ones. It must not be lost, repeated or shown out of order.

1. The client reconnects with `/ws?matchId=demo&since=41`.
2. The hub adds the socket to the match in **syncing** mode: new balls for it are held in a buffer.
3. The hub sends everything after 41, from memory if recent (last 1,500 balls), otherwise from the database.
4. It sends the buffer, skipping any `seq` already sent, and switches the socket to live.

Joining **before** reading is what closes the gap. Skipping by `seq` is what removes duplicates. No locks are needed. The client also ignores any `seq` it already has.

`hello` carries a `history` value. If the server lost its database (possible on free hosting), the value changes and the client reloads instead of mixing two matches.

## Predictions

- A fan can only predict the **next** over. The insert runs in a transaction that first checks whether that over has a ball yet, so nobody can slip in after it starts.
- A unique key on fan and over allows one prediction, even if the button is pressed ten times at once.
- 10 points for the right range, 3 for the one next to it. Overs that are never bowled are voided.

## AI: used for words, never for numbers

| Feature | What the model does | What stops it inventing things |
|---|---|---|
| Commentary | Words one ball in an exciting way | Sees only that ball's data. A number that isn't in it means the line is rejected and the template stays. |
| Ask the match | Answers unusual questions only | Common questions are answered by code from the scorecard. Otherwise the model gets a fact sheet built from the database, and its numbers are checked against it. |
| Innings summary | Words the headline | Code picks the 3 highlights. The headline is checked too. |
| Chat moderation | Allows or blocks a message | A word list runs first, and decides alone if the AI is down or slow (3.5 s limit). |

**When a provider fails:** each has its own circuit breaker (three failures in a row and it is skipped for 30 seconds), and the next provider is tried within the same call. Live features (moderation, Ask) and background ones (commentary, summaries) have separate breakers, so a rate limit on commentary doesn't switch off moderation. Commentary calls are also spread over the day, because one call every 5 seconds would use up Gemini's 500 free requests in about 42 minutes. With no AI at all, every feature still works from templates, rules and the word list.

**Limits of the check:** it verifies numbers, not every word. A sentence with the right numbers but a wrong description could still get through.

## Data model

| Table | Key points |
|---|---|
| `users` | Unique email, bcrypt password hash, role `fan` or `admin` |
| `matches` | One row per match; `demo` is always there |
| `balls` | Key is `(match_id, seq)`. The one source of truth: every score is worked out from it |
| `predictions` | Unique per fan, game, innings and over; status `open`, `scored` or `void` |
| `chat_messages` | Only messages that passed moderation |
| `innings_summaries` | Text and 3 highlights |
| `push_subscriptions` | One row per browser with alerts on |

The score isn't stored separately. `scoreboard.js` calculates it from the balls, and **the browser runs the same file**, so the server and the phone can't disagree.

## Security

- Tokens hold a user id and sign-up time, never a role. The role is read from the database on every request, so a forged role does nothing.
- The sign-up time matters because ids start again if the database is lost. Without it, an old token could open a stranger's account.
- Rate limits on sign-in, chat and Ask. Chat text is cleaned of invisible characters before checking.
- Strict Content Security Policy. Alerts are only sent to real browser push services.
- Secrets come from environment variables and are never committed.

## Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| **SQLite** | No separate database to run; transactions are simple and fast at this size | One machine, one writer. At large scale: Postgres |
| **WebSocket, not polling** | A ball reaches everyone at once | Needs heartbeats and reconnect logic |
| **No frontend framework** | Small and fast on cheap phones; no build step | More hand-written DOM code in one large file |
| **Redis is optional** | Runs as one process, or as several with a Redis URL | Two code paths to test |
| **Rules before AI** | Exact, free and instant for common questions | More patterns to maintain |
| **Free hosting** | No cost | Sleeps after 15 idle minutes and loses its data |

## More than one server

With `REDIS_URL` set, any number of instances share events over Redis. One holds a lock and runs the simulator; if it dies, another takes over in about 10 seconds and resumes the same game from the database. `docker compose up --build` starts two instances, Redis and nginx on one machine. They share one SQLite file, so spreading over several machines would need Postgres first.

**What breaks first at 100,000 fans?** Sending each ball to 100,000 sockets from one Node process. The fix is more hub instances of about 10,000 to 20,000 fans each. The README covers [what breaks after that](README.md#what-breaks-first-at-100000-fans).

## Tests

`npm test` runs 111 tests: cricket rules, AI safety, the full API contract, reconnect and replay, two servers with a leader crash, and a real Chrome using the app. `scripts/loadtest.js` measures the live link: 50 fans at once got every ball within 0.15 seconds.
