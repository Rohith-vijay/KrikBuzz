# Engineering log: what broke, how it was found, how it was fixed

Audit of 22 Dec 2026. The 75 tests that existed were all green. These bugs were found by reading the code against the brief, writing a probe script to reproduce each suspicion, and running against the real Gemini API instead of a fake. Each has a test in `test/regression.test.js` or `test/scaleout.test.js` unless noted.

## Would have hurt on the live link

| What broke | Why the tests missed it | Fix |
|---|---|---|
| **One malformed request crashed the server.** `GET //` with an `Upgrade` header made `new URL()` throw outside any handler. | Tests only sent valid upgrades. | `URL.canParse`, and a catch on the async connect handler. |
| **AI moderation never ran.** The call used `maxTokens: 3`. Gemini then returns `MAX_TOKENS` with no text, which looked like an outage, so chat fell back to the word list and let everything else through. | Unit tests used a fake LLM that always answered. | `maxTokens: 20`. A refusal by Gemini's own safety filter now means BLOCK, not "provider down". |
| **Commentary starved the other AI features.** One call per ball is 24 a minute. In a burst of back-to-back calls the key began timing out after 6 and the shared circuit breaker opened, which also switched off moderation and Ask. | No test ran at match pace against a real key. | Balls within 5 s share one call (each line is still checked against its own ball). Commentary has its own breaker. With nobody watching, no calls are made. |
| **Failover could not help with a hang.** The first provider could use the whole time budget. Gemini was measured taking 14-15 s on 2 of 12 calls. | The failover test used fast errors, not hangs. | A provider with a backup behind it gets 60% of the budget. |
| **Long replays cut slow phones off.** A replay was written without waiting for the client, so more than 2 MB of backlog hit the "lagging client" limit. | Test databases were small. | Replay waits for the client to drain. The longest replay is 5,000 balls (about 3.5 h), flagged `truncated`; `GET /balls?since=` still pages through everything. |
| **Changing `ADMIN_PASSWORD` did nothing** once the account existed, and production fell back to the password printed in the README. | Every test starts with a new database. | The stored hash follows the variable. Production without one generates a random password in `DATA_DIR/.admin-password`. |

## Wrong answers

- "Who is the **Top Scorer**?" got "Top Scorer isn't playing in this match": Title Case looked like a person's name.
- "How many runs in the **last over**?", "in over 3", "after 5 overs" and "in the first innings" all got the team's current total. They now have exact rules. A question the scorecard can't settle ("who bowled the last over?") goes to the LLM or is refused.
- The batter "on strike" was the one who faced the *last* ball, so it was wrong after every single and named a dismissed batter after a wicket. A test now compares the scorecard with the engine after every ball of 500.
- Batters were given out bowled, caught or lbw off a free hit.
- Moderation blocked "this pitc**h has holes**" and "**choti ya**ar" because it joined words together. Hindi script was not checked at all.

## Smaller

- `Retry-After` was wrong if you kept tapping Send: refused attempts extended the block.
- Admin "start" did nothing on a paused match. Fractional `overs` were accepted. A bad `%` escape in a URL was a 500.
- A ball whose AI line was lost in a restart had no commentary. The template line is now stored with the ball.
- Chat sent while a fan was disconnected never appeared until a reload (browser test). "Last game" went stale when a new game began (no test).
- The green "+10" on a correct prediction failed WCAG AA contrast in the light theme. The axe audit only caught it when the test fan happened to guess right, so it now always shows every kind of result.
- The Wicket alerts button looked dead while the browser registered with its push service (over 25 s in a fresh Chrome profile), voice Ask stopped silently when speech was not recognised, and failed push sends were not logged. All three now say what is happening.
- The brief asks for an AI line on every ball, but a ball the AI missed kept its template line for good. It is now retried along with later balls.
- Signed-out fans behind one IP (mobile networks, campus Wi-Fi) shared one fan's limit of 20 questions a minute. The limit per IP is now 120; signed-in fans still get 20 each.
- **Two servers starting together on a new disk crashed** in 12 of 18 tries: "database is locked" while switching to WAL, or both creating the admin account. They could also generate different push keys. Only found by running the Docker setup for real; now 0 of 18.
- After a crash, nginx kept trying the dead instance until it timed out. It now gives up after 2 s and its workers share which instance is down.
- Opened with no connection, the app showed the saved score as if it were live, because the service worker answered API calls from its cache. The page now uses only its own saved copy, labelled with its time, and saves again when the app is closed. An offline page could also have run a script from an older deploy.
- The alerts button was hidden on iPhone with no reason given, and stayed "on" after the server lost the subscription. It now explains "Add to Home Screen", and a kept subscription is registered again on each visit.
- Anyone could register any URL for push, and the server would call it on every wicket. Only real push services are accepted now.
- The default Groq model had been retired, so every Groq call returned 404. Fake-provider tests could not see that; the first call with a real key did. The default is now `qwen/qwen3.8-27b`, and a 401, 403 or 404 pauses that provider for 10 minutes instead of being retried on every call.
- **On a host without a disk, an old sign-in could open a stranger's account.** Tokens held only the user id, and ids start again when the database is lost, while the signing secret stays the same. Found when moving the live link to a free plan. Tokens now also hold the sign-up time. The live feed had a milder version: a fan reconnecting to a server that had restarted empty and already moved ahead would mix old and new balls. The server now says which match history it has.
- **AI commentary stopped after about 42 minutes a day.** One call every 5 s uses up Gemini's 500 free requests, and the live link then showed template lines until the next day. Found on 25 Dec by asking the provider why it answered 429. Calls are now spread over the day: full speed for the first few minutes of a visit, then fewer. A test simulates 24 hours of constant viewing. The allowance is kept in memory, so a server that restarts many times in a day could still run out.

## Known limits

- **Free hosting.** The live link sleeps after 15 minutes without visitors and then loses its accounts, predictions and ball history. While it is awake nothing is lost on a reconnect. A persistent disk fixes it.
- **AI on free plans.** With real Groq and Gemini keys, a 45 s run on 22 Dec gave 13 of 18 balls an AI line and all 3 moderation checks a correct AI verdict in about 0.5 s. Missed balls now get their AI line with a later call. A run on 23 Dec gave 18 of 18, but Gemini was healthy then, so catching up has only been seen in the test, not against a real slow spell. Failover was checked with a bad key on each side. Groq's free plan allows 100 requests a day; after that, moderation and Ask go to Gemini, then to the word list and the rule-based answers. With the laptop busy running the test suite, 2 of 9 moderation checks missed the 3.5 s limit and used the word list, which let a threat through.
- **Two-instance mode** was run with Docker, a real Redis 7 and nginx on one laptop: 50 fans gap-free, and after killing the leader the match resumed in about 9 s. It has not run on a cloud host.
- **iPhone** behaviour is tested by imitating Safari in Chrome, not on a real iPhone.
- **Wicket push** was checked end to end on the live link (25 Dec): server, Google's push service, Chrome's service worker, notification shown. It has not been tried on an iPhone. **Voice** was checked on the live link with Chrome's real online recogniser and a computer-generated voice; the automated tests use a stand-in, and it has not been tried with a person speaking.
- **SQLite** means one machine. See "What breaks first at 100,000 fans" in the README.
