/**
 * Thin, provider-agnostic LLM client (Groq, Gemini, OpenRouter) built on fetch.
 * Guardrails for the live system:
 *  - hard timeout on every call
 *  - concurrency cap: when saturated we fail fast so callers use their
 *    deterministic fallback instead of queueing behind the LLM
 *  - failover: every configured provider is tried in order, each with its own
 *    circuit breaker (after 3 failures in a row it is skipped for 30 s)
 *  - two lanes with separate breakers: "background" (commentary, summaries) and
 *    "interactive" (moderation, Ask). When commentary hits a rate limit, only
 *    commentary backs off; chat moderation keeps its AI check.
 *    Groq answers fastest but its free plan allows only 100 requests a day, so when
 *    another provider is configured Groq is kept for the interactive lane.
 * With no API key configured, `available` is false and every feature runs on
 * its deterministic path (the app is fully functional offline).
 */
const DEFAULT_MODELS = {
  groq: 'qwen/qwen3.8-27b', // ~150 ms a reply; llama-3.1-8b-instant was retired by Groq
  // 2.x models are closed to new keys; the -latest alias keeps tracking the current lite model
  gemini: 'gemini-flash-lite-latest',
  openrouter: 'meta-llama/llama-3.1-8b-instruct',
};

export class LLM {
  constructor(cfg, logger = console) {
    this.cfg = cfg;
    this.log = logger;
    this.inFlight = 0;
    this.maxInFlight = 4;
    this.providers = this.pickProviders();
    this.provider = this.providers[0] || null; // primary, kept for callers that report it
    this.stats = { calls: 0, ok: 0, failed: 0, skipped: 0, failovers: 0 };
  }

  pickProviders() {
    const c = this.cfg;
    if (c.disabled) return [];
    const keys = { groq: c.groqKey, gemini: c.geminiKey, openrouter: c.openrouterKey };
    const order = c.provider ? [c.provider, ...Object.keys(keys).filter((p) => p !== c.provider)] : Object.keys(keys);
    return order.filter((p) => keys[p]).map((name, i) => ({
      name,
      // LLM_MODEL applies to the primary provider only; fallbacks use their own default
      model: (i === 0 && c.model) || DEFAULT_MODELS[name],
      failures: 0,
      openUntil: 0,
      background: { failures: 0, openUntil: 0 },
    }));
  }

  get available() { return this.availableFor('interactive'); }

  availableFor(lane) {
    const now = Date.now();
    return this.chain(lane).some((p) => now >= this.breaker(p, lane).openUntil);
  }

  /** Providers to try for a lane, in order. */
  chain(lane) {
    const others = this.providers.filter((p) => p.name !== 'groq');
    return lane === 'background' && others.length ? others : this.providers;
  }

  breaker(p, lane) { return lane === 'background' ? p.background : p; }

  get info() {
    return {
      provider: this.provider?.name || 'none',
      model: this.provider?.model || null,
      chain: this.providers.map((p) => ({ name: p.name, model: p.model, open: Date.now() < p.openUntil, backgroundOpen: Date.now() < p.background.openUntil })),
      ...this.stats,
    };
  }

  async complete({ system, user, maxTokens = 120, temperature = 0.4, timeoutMs, lane = 'interactive' }) {
    if (!this.availableFor(lane)) { this.stats.skipped++; throw new Error('llm unavailable'); }
    if (this.inFlight >= this.maxInFlight) { this.stats.skipped++; throw new Error('llm busy'); }
    this.inFlight++;
    this.stats.calls++;
    // one time budget for the whole call, fallbacks included: the feed never waits longer
    const budget = timeoutMs || this.cfg.timeoutMs;
    const overall = AbortSignal.timeout(budget);
    let lastErr = new Error('llm unavailable');
    try {
      let tried = 0;
      const chain = this.chain(lane);
      for (const [i, p] of chain.entries()) {
        const br = this.breaker(p, lane);
        if (Date.now() < br.openUntil || overall.aborted) continue;
        // a provider that hangs (Gemini sometimes takes 15 s) must leave time for the next one
        const hasBackup = chain.slice(i + 1).some((q) => Date.now() >= this.breaker(q, lane).openUntil);
        const signal = hasBackup ? AbortSignal.any([overall, AbortSignal.timeout(budget * 0.6)]) : overall;
        if (tried++) this.stats.failovers++;
        try {
          const text = p.name === 'gemini'
            ? await this.gemini(p, system, user, maxTokens, temperature, signal)
            : await this.openaiCompatible(p, system, user, maxTokens, temperature, signal);
          if (!text.trim()) throw new Error(`${p.name} returned an empty answer`);
          br.failures = 0;
          this.stats.ok++;
          return text.trim();
        } catch (e) {
          // the provider refused the content itself: it is healthy, and the caller needs to know why
          if (e.blocked) { br.failures = 0; throw e; }
          lastErr = e;
          this.stats.lastError = `${p.name}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`.slice(0, 160);
          br.failures++;
          let pause = br.failures >= 3 ? 30 : 0;
          // over quota: commentary steps aside at once, and nothing keeps asking when there is a backup
          if (e.status === 429 && (lane === 'background' || hasBackup)) pause = 60;
          // bad key or retired model: retrying every call can't fix that
          if ([401, 403, 404].includes(e.status)) pause = 600;
          if (pause) {
            br.openUntil = Date.now() + pause * 1000;
            br.failures = 0;
            this.log.warn?.(`LLM ${p.name} (${lane}) circuit open for ${pause}s: ${e.message}`);
          }
        }
      }
      this.stats.failed++;
      throw lastErr;
    } finally {
      this.inFlight--;
    }
  }

  async openaiCompatible(p, system, user, maxTokens, temperature, signal) {
    const isGroq = p.name === 'groq';
    const url = isGroq
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const key = isGroq ? this.cfg.groqKey : this.cfg.openrouterKey;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: p.model,
        max_tokens: maxTokens,
        temperature,
        // these models "think" by default, which would use up the token limit before any answer
        ...(isGroq && p.model.startsWith('qwen/') ? { reasoning_effort: 'none' } : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw Object.assign(new Error(`${p.name} HTTP ${res.status}`), { status: res.status });
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  async gemini(p, system, user, maxTokens, temperature, signal) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${p.model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.cfg.geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        // short factual answers: minimal "thinking", so the token limit and the time budget go to the answer
        generationConfig: { maxOutputTokens: maxTokens, temperature, thinkingConfig: { thinkingLevel: 'minimal' } },
      }),
    });
    if (!res.ok) throw Object.assign(new Error(`gemini HTTP ${res.status}`), { status: res.status });
    const data = await res.json();
    const cand = data.candidates?.[0];
    if (data.promptFeedback?.blockReason || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(cand?.finishReason)) {
      throw Object.assign(new Error('gemini refused the content (safety)'), { blocked: true });
    }
    return cand?.content?.parts?.map((x) => x.text || '').join('') || '';
  }
}
