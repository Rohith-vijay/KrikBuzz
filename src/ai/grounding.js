/**
 * The "never invent a number" guardrail.
 * Every number that appears in LLM output (digits, ordinals or number words)
 * must exist in the facts we handed the model. If not, the output is rejected
 * and the caller falls back to its deterministic text.
 */

const WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, once: 1, twice: 2, single: 1,
  double: 2, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7,
  eighth: 8, ninth: 9, tenth: 10,
};
// cricket words that look like numbers but are not claims: "a four", "a six", "single"
const CRICKET_TERMS = new Set(['four', 'six', 'fours', 'sixes', 'single', 'double', 'first', 'second', 'once']);

const norm = (n) => {
  const x = Number(n);
  return Number.isFinite(x) ? String(Math.round(x * 100) / 100) : null;
};

export function numbersIn(text) {
  const out = new Set();
  const s = String(text).toLowerCase();
  // "5x4" (five fours) and "T10" are notation, not claims: skip digits glued to a letter before them
  for (const m of s.matchAll(/(?<![a-z\d.])\d+(?:\.\d+)?/g)) {
    const v = norm(m[0]);
    if (v !== null) out.add(v);
  }
  for (const m of s.matchAll(/[a-z]+/g)) {
    const w = m[0];
    if (w in WORDS && !CRICKET_TERMS.has(w)) out.add(String(WORDS[w]));
  }
  return out;
}

/** Every number contained anywhere in a facts object (including inside strings). */
export function numbersInFacts(facts) {
  const out = new Set();
  const walk = (v) => {
    if (v == null) return;
    if (typeof v === 'number') { const n = norm(v); if (n) out.add(n); return; }
    if (typeof v === 'string') { for (const n of numbersIn(v)) out.add(n); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(facts);
  return out;
}

/** { ok, unsupported[] } — ok only if all numbers in `text` are in `facts` (or `extra`). */
export function checkGrounded(text, facts, extra = []) {
  const allowed = numbersInFacts(facts);
  for (const e of extra) for (const n of numbersIn(String(e))) allowed.add(n);
  const unsupported = [...numbersIn(text)].filter((n) => !allowed.has(n));
  return { ok: unsupported.length === 0, unsupported };
}

/** Make LLM output safe to show as a single line. */
export function oneLine(text, max = 160) {
  let t = String(text || '').replace(/\s+/g, ' ').replace(/^["'“”\s]+|["'“”\s]+$/g, '').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return t;
}
