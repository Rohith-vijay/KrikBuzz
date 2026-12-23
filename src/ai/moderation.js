/**
 * Chat moderation in two layers:
 *  1. a fast local filter (normalised against leetspeak, spacing and repeated
 *     letters) for English and Hinglish abuse: catches the obvious, costs 0 ms
 *  2. the LLM classifier for everything else (threats, harassment, hate,
 *     slurs in other spellings), with a tight timeout.
 * If the LLM is down we fall back to the local filter only (fail-open on
 * the LLM, never on the word list) so chat keeps flowing during a match.
 */

const BLOCKLIST = [
  // English
  'fuck', 'fucker', 'motherfucker', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'cunt', 'slut', 'whore',
  'retard', 'faggot', 'nigger', 'nigga', 'rape', 'kill yourself', 'kys',
  // Hinglish
  'chutiya', 'chutia', 'chootiya', 'chotiya', 'madarchod', 'mc', 'bhenchod', 'behenchod', 'bc', 'bsdk', 'bhosdike', 'bhosdi',
  'chu tiya', 'jaan se maar', 'fck', 'ass hole', 'gandu', 'randi', 'harami', 'lauda', 'lavda', 'lodu', 'chod', 'kutta', 'kutte', 'kamina', 'saala kutta',
];

// the same words in Devanagari; matched on the original text
const DEVANAGARI = /चुतिया|चूतिया|मादरचोद|भेनचोद|बहनचोद|भोसड़ी|भोसडी|गांडू|रंडी|हरामी|हरामज़ादे|हरामजादे/u;

// unambiguous words that are also caught inside other words or spelled out ("f u c k")
const SUBSTRING_OK = new Set(['fuck', 'motherfucker', 'chutiya', 'chutia', 'chootiya', 'chotiya', 'madarchod', 'bhenchod', 'behenchod', 'bhosdike', 'nigger', 'faggot', 'asshole']);

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i', '+': 't' };

export function normalise(text) {
  return String(text)
    .toLowerCase()
    .replace(/[013457@$!+]/g, (c) => LEET[c])
    .replace(/(.)\1{2,}/g, '$1$1') // "fuuuuck" -> "fuuck"
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "f*cking", "b**ch": each * or # stands for one letter; the first letter and one more must match. */
const MASKED = [...SUBSTRING_OK, 'shit', 'bitch', 'bastard', 'cunt', 'gandu', 'randi'];
function maskedAbuse(text) {
  return (String(text).toLowerCase().match(/[a-z][a-z*#]*[*#][a-z*#]*/g) || []).some((t) =>
    MASKED.some((bad) => {
      if (t.length < bad.length || t[0] !== bad[0]) return false;
      const head = [...t.slice(0, bad.length)];
      return head.some((c) => c === '*' || c === '#')
        && head.every((c, i) => c === bad[i] || c === '*' || c === '#')
        && head.filter((c, i) => c === bad[i]).length >= 2;
    }));
}

export function localCheck(text) {
  if (maskedAbuse(text)) return { allowed: false, reason: 'abusive language', source: 'filter' };
  if (DEVANAGARI.test(String(text).normalize('NFC'))) return { allowed: false, reason: 'abusive language', source: 'filter' };
  const n = normalise(text);
  const dedup = (s) => s.replace(/(.)\1+/g, '$1');
  // Only runs of one- and two-letter pieces are joined ("b h e n c h o d", "fu ck"). Joining whole
  // words blocked innocent messages: "this pitcH HAS HOLEs", "CHOTI YAar".
  const spelledOut = (n.match(/\b[a-z]{1,2}(?: [a-z]{1,2})+\b/g) || []).map((s) => s.replace(/ /g, ''));
  const tokens = [...n.split(' '), ...spelledOut].map(dedup);
  const words = new Set(tokens);
  for (const bad of BLOCKLIST) {
    if (bad.includes(' ')) {
      if (n.includes(bad)) return { allowed: false, reason: 'abusive language', source: 'filter' };
    } else if (!SUBSTRING_OK.has(bad)) {
      // whole words only, so "grapes", "Dickson" and "grandstand" stay allowed
      if (words.has(dedup(bad)) || words.has(`${dedup(bad)}s`)) {
        return { allowed: false, reason: 'abusive language', source: 'filter' };
      }
    } else if (tokens.some((t) => t.includes(dedup(bad)))) {
      return { allowed: false, reason: 'abusive language', source: 'filter' };
    }
  }
  return { allowed: true, source: 'filter' };
}

const SYSTEM = `You moderate a live cricket fan chat in India (English, Hindi, Hinglish).
Block: abuse or slurs at anyone, hate against a group (religion, caste, region, nationality, gender), threats, sexual harassment, doxxing, spam links.
Allow: banter, criticism of players or teams, passionate but clean language.
Reply with exactly one word: ALLOW or BLOCK.`;

export async function moderate(llm, text) {
  const local = localCheck(text);
  if (!local.allowed) return local;
  if (/(https?:\/\/|www\.)\S+|\b(bit\.ly|t\.me|tinyurl\.com|wa\.me|goo\.gl)\/\S+/i.test(text)) return { allowed: false, reason: 'links are not allowed', source: 'filter' };
  if (!llm?.available) return local;
  try {
    // not maxTokens: 3. Gemini then stops before any text, which looked like an outage and let everything through
    const out = await llm.complete({ system: SYSTEM, user: text, maxTokens: 20, temperature: 0, timeoutMs: 3500 });
    if (/BLOCK/i.test(out)) return { allowed: false, reason: 'message violates chat guidelines', source: 'ai' };
    return { allowed: true, source: 'ai' };
  } catch (e) {
    // the provider's own safety filter would not even read it
    if (e?.blocked) return { allowed: false, reason: 'message violates chat guidelines', source: 'ai' };
    return local;
  }
}
