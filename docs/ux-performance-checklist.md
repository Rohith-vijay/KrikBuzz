# UX and performance checklist

These are the basics that strong product teams treat as non-negotiable for a fast, usable web app, mapped to where each one lives in Krikbuzz Live. Each item is either covered by an automated test or by an audit (Lighthouse, axe-core).

## Loading performance (Core Web Vitals)

| Practice | How it's done | Checked by |
|---|---|---|
| Fast LCP (< 2.5 s) | Small no-framework bundle, CSS in `<head>`, module script deferred by default, shared module `modulepreload`ed | Lighthouse mobile: LCP 1.5 s |
| No layout shift (CLS < 0.1) | Skeletons reserve the hero and feed space; tabular numbers for scores | Lighthouse: CLS 0 |
| Responsive input (INP < 200 ms) | One feed row inserted per ball (not a re-render), scorecard rendered only while visible, `requestAnimationFrame` batching | Lighthouse TBT, RUM INP |
| Long-term caching | Content-hashed `?v=` URLs, `immutable` for a year; `no-cache` HTML; ETag/304 | `contract.web.test.js` |
| Compression | gzip for JSON and assets > 1 KB | `contract.web.test.js`, `contract.edge.test.js` |
| No network waterfall | `modulepreload` for the scoreboard module that `app.js` imports | `contract.web.test.js` |
| Defer non-critical work | Chat history and service worker load in `requestIdleCallback` | Lighthouse |
| Offscreen rendering | `content-visibility: auto` on feed rows | Lighthouse DOM/paint |
| No forced reflow | Score "bump" uses the Web Animations API | Lighthouse forced-reflow insight |
| Real-user monitoring | LCP/FCP/CLS/INP/TTFB and JS errors via `sendBeacon` to `/api/telemetry`, p75 in `/api/health/details` | `contract.web.test.js` |

## Real-time and resilience

| Practice | How it's done | Checked by |
|---|---|---|
| Gap-free reconnect | `since=` replay, memory ring then DB pages, dedup by seq | `contract.test.js`, load test |
| Backoff with jitter | Exponential backoff capped at 10 s, ±30% jitter | code review |
| Dead-socket detection | 10 s server heartbeat, client closes after 25 s silence | `contract.edge.test.js` |
| Offline mode | Service worker app shell, last scorecard from cache, banner with saved time | `e2e.browser.test.js` |
| Long absence | Over 60 s offline: one REST reload instead of a long replay | code + README |
| Degrade, don't fail | LLM timeouts, failover, circuit breakers, template fallbacks | `unit.platform.test.js` |

## Accessibility (WCAG 2.1 AA)

| Practice | How it's done | Checked by |
|---|---|---|
| Contrast ≥ 4.5:1 | Fixed AA-safe chip and button colours in both themes | axe-core in both themes |
| Keyboard | Skip link, WAI-ARIA tabs (arrows, Home, End), visible `:focus-visible` ring, dialog focus | `e2e.browser.test.js` |
| Screen readers | Live regions for wickets and boundaries, labelled charts and tables, `aria-current` on your leaderboard row, striker announced | axe-core |
| Name matches visible label | Account button name starts with its visible text | axe-core |
| Heading order | h1 score, h2 per panel/section, h3 within | Lighthouse |
| Tap targets | ≥ 36 px (44 px for primary actions) | `e2e.browser.test.js` |
| Reduced motion | All animations off under `prefers-reduced-motion` | CSS |
| Forms | Labels, `aria-invalid`, `role="alert"` errors, `autocomplete`, `inputmode`, `enterkeyhint` | `e2e.browser.test.js` |

## UX patterns

| Practice | How it's done |
|---|---|
| Deep links and Back button | Tabs have their own URL fragment; `popstate` restores the tab |
| Glanceable background tab | Live score in `document.title` |
| Theme | System default, remembered toggle, applied before first paint |
| Don't steal the user's place | Chat "New messages" pill; predict box keeps focus across balls |
| Clear feedback | Toasts (max 3, tap to dismiss), inline errors, loading skeletons, empty states, retry on load failure |
| Session expiry | Toast and sign-out on a 401 |
| Share | Web Share API, falling back to copy-to-clipboard |
| Install | `beforeinstallprompt` card with "Not now" remembered |
| Mobile polish | Safe-area insets, no horizontal scroll, compact header, `touch-action: manipulation`, no tap highlight |
| Print | Print stylesheet shows just the score and scorecard |

## Security and platform

| Practice | How it's done | Checked by |
|---|---|---|
| CSP without `unsafe-inline` scripts | Inline theme snippet allowed by SHA-256 | `contract.web.test.js` |
| Clickjacking, sniffing, referrer | `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `strict-origin-when-cross-origin` | `contract.web.test.js` |
| Isolation | COOP and CORP `same-origin`; `Permissions-Policy` allows only the microphone | `contract.web.test.js` |
| HTTPS | HSTS when behind TLS | `contract.web.test.js` |
| Real 404s | Missing files get 404 (HTML or JSON); client routes get the app | `contract.web.test.js` |
| SEO and sharing | Meta description, Open Graph, `robots.txt` (API disallowed), manifest | Lighthouse SEO 100 |
| Secrets | `.env` (gitignored) loaded with `--env-file-if-exists`; JWT secret and VAPID keys persisted in `DATA_DIR` | `.gitignore` |

## Known trade-offs

- **No minification.** Gzip already shrinks the JS; minifying would save about 3 KB more but would need a build step.
- **About 1,000 DOM nodes** come from the 150-ball feed. Off-screen rows skip layout and paint (`content-visibility`), so this costs little.
