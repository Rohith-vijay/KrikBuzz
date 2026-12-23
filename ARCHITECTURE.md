# Architecture

Krikbuzz Live is one Node process that can also run as several. It serves the web app, the REST API and the WebSocket hub, and one instance bowls the balls.

```mermaid
flowchart LR
  Fan["Fan's phone (PWA)"] -- "REST /api" --> API["Express API"]
  Fan <-- "WebSocket /ws" --> Hub["WebSocket hub"]
  Sim["Ball simulator (leader only)"] -- "1. commit ball and scores" --> DB[("SQLite")]
  Sim -- "2. publish" --> Bus["Bus: in-process or Redis"]
  Bus --> Hub
  API --> DB
  Hub -- "missed balls" --> DB
  Sim -. "3. afterwards" .-> AI["AI commentary and summary"]
  AI --> Bus
  API --> Ask["Ask the match, chat moderation"]
  Ask --> LLM["Gemini, Groq or OpenRouter"]
  AI --> LLM
  Sim -. wicket .-> Push["Web push"]
```

## The path of one ball

1. The simulator generates a delivery.
2. One transaction stores the ball, closes that over's predictions and, on the last ball, scores them.
3. The ball is published. Every hub sends it to its fans.
4. Only then do AI commentary, innings summary and wicket alerts start. They can be slow or fail without delaying a ball. A plain template line is stored with the ball, and the AI line replaces it.

**Commit before publish** is the rule everything else depends on: whatever a fan has seen live can always be read back.

## Reconnect without gaps

The client remembers the last `seq` it applied and reconnects with `/ws?since=<seq>`. The server adds the socket to the room but buffers its live events, sends the missed balls in order, then flushes the buffer and skips anything already sent. The fan gets every ball once, in order, missed ones first.

## Data model

| Table | Key | Notes |
|---|---|---|
| `users` | `id`, unique `email` | bcrypt hash; `role` is `fan` or `admin`, read from here on every request |
| `matches` | `id` | `demo` always exists |
| `balls` | `(match_id, seq)` | one row per delivery; `seq` only goes up, also across games |
| `predictions` | unique `(match_id, user_id, game, innings, over_no)` | the unique key is what stops double predictions |
| `chat_messages` | `id` | only messages that passed moderation |
| `innings_summaries` | `(match_id, game, innings)` | text and three highlights |
| `push_subscriptions` | `endpoint` | removed when the push service says it is gone |

The score is never stored. `src/cricket/scoreboard.js` computes it from the balls, and the browser runs the same file, so server and client cannot disagree.

## Keeping the AI honest

- The model never does the maths. Common questions are answered by code from the scorecard.
- Other questions send the model a set of facts from the database, with an instruction to refuse anything else.
- Every number in the reply must appear in those facts or in the question. If one does not, the reply is replaced by a refusal, or by the template for commentary.
- Each call has a time limit, a second provider to fall back on and a circuit breaker.

## Trade-offs

| Choice | Why | What it costs |
|---|---|---|
| SQLite | No database server to run, and real transactions for locking predictions | One machine and one writer. Moving to Postgres is the first step to grow |
| Own `ws` hub, not Socket.IO | The brief fixes the message format, and replay needs exact control | Heartbeat and reconnect are our own code, so they are tested |
| Redis only when scaling | One instance needs nothing extra | Two code paths for the bus; `test/scaleout.test.js` covers the second |
| Plain JavaScript client | Small, fast first load, no build step | More manual DOM code than React |
| Balls share AI calls | 24 balls a minute is too many for free plans | An AI line can arrive a few seconds after its ball |
| Rules first, model second in Ask | Exact answers at no cost | Every new kind of question needs a rule or goes to the model |
| Balls are kept forever | Simple, and any `since` works | About 35,000 rows a day at one ball every 2.5 s, so a long-running host needs disk space or a clean-up job |

## What breaks first at 100,000 fans

Sending each ball to 100,000 sockets from one process. The fix is more hub instances over Redis, which is already supported, at roughly 10,000 to 20,000 fans each. Then come reconnect storms, SQLite's single writer when everyone predicts at once, and chat volume. The README lists each with its fix.
