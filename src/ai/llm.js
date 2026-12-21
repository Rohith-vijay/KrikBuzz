/**
 * Thin, provider-agnostic LLM client (Groq, Gemini, OpenRouter) built on fetch.
 * Guardrails for the live system:
 *  - hard timeout on every call
 *  - concurrency cap: when saturated we fail fast so callers use their
 *    deterministic fallback instead of queueing behind the LLM
 *  - circuit breaker: after repeated failures the LLM is skipped for a while
 * With no API key configured, `available` is false and every feature runs on
 * its deterministic path (the app is fully functional offline).
 */
export class LLM {
  constructor(cfg, logger = console) {
    this.cfg = cfg;
    this.log = logger;
    this.inFlight = 0;
    this.maxInFlight = 4;
    this.failures = 0;
    this.openUntil = 0;
    this.provider = this.pickProvider();
    this.stats = { calls: 0, ok: 0, failed: 0, skipped: 0 };
  }

  pickProvider() {
    const c = this.cfg;
    if (c.disabled) return null;
    const order = c.provider ? [c.provider] : ['groq', 'gemini', 'openrouter'];
    for (const p of order) {
      if (p === 'groq' && c.groqKey) return { name: 'groq', model: c.model || 'llama-3.1-8b-instant' };
      if (p === 'gemini' && c.geminiKey) return { name: 'gemini', model: c.model || 'gemini-2.0-flash' };
      if (p === 'openrouter' && c.openrouterKey)
        return { name: 'openrouter', model: c.model || 'meta-llama/llama-3.1-8b-instruct' };
    }
    return null;
  }

  get available() {
    return !!this.provider && Date.now() >= this.openUntil;
  }

  get info() {
    return { provider: this.provider?.name || 'none', model: this.provider?.model || null, ...this.stats };
  }

  async complete({ system, user, maxTokens = 120, temperature = 0.4, timeoutMs }) {
    if (!this.available) { this.stats.skipped++; throw new Error('llm unavailable'); }
    if (this.inFlight >= this.maxInFlight) { this.stats.skipped++; throw new Error('llm busy'); }
    this.inFlight++;
    this.stats.calls++;
    const signal = AbortSignal.timeout(timeoutMs || this.cfg.timeoutMs);
    try {
      const text = this.provider.name === 'gemini'
        ? await this.gemini(system, user, maxTokens, temperature, signal)
        : await this.openaiCompatible(system, user, maxTokens, temperature, signal);
      this.failures = 0;
      this.stats.ok++;
      return text.trim();
    } catch (e) {
      this.stats.failed++;
      if (++this.failures >= 3) {
        this.openUntil = Date.now() + 30_000;
        this.failures = 0;
        this.log.warn?.(`LLM circuit open for 30s: ${e.message}`);
      }
      throw e;
    } finally {
      this.inFlight--;
    }
  }

  async openaiCompatible(system, user, maxTokens, temperature, signal) {
    const isGroq = this.provider.name === 'groq';
    const url = isGroq
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const key = isGroq ? this.cfg.groqKey : this.cfg.openrouterKey;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: this.provider.model,
        max_tokens: maxTokens,
        temperature,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${this.provider.name} HTTP ${res.status}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  async gemini(system, user, maxTokens, temperature, signal) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.provider.model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.cfg.geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature },
      }),
    });
    if (!res.ok) throw new Error(`gemini HTTP ${res.status}`);
    const data = await res.json();
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  }
}
