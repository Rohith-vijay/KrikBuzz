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
  'gandu', 'randi', 'harami', 'lauda', 'lavda', 'lodu', 'chod', 'kutta', 'kutte', 'kamina', 'saala kutta',
];

// unambiguous words that are also caught inside other words or with spaces ("f u c k")
const SUBSTRING_OK = new Set(['fuck', 'motherfucker', 'chutiya', 'chutia', 'chootiya', 'chotiya', 'madarchod', 'bhenchod', 'behenchod', 'bhosdike', 'nigger', 'faggot', 'asshole']);

const LEET ={ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i', '+': 't' };

export function normalise(text) {
  return String(text)
    .toLowerCase()
    .replace(/[013457@$!+]/g, (c) => LEET[c])
    .replace(/(.)\1{2,}/g, '$1$1') // "fuuuuck" -> "fuuck"
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function localCheck(text) {
  const n = normalise(text);
  const squashed = n.replace(/\s/g, '');
  const dedup = (s) => s.replace(/(.)\1+/g, '$1');
  const words = new Set(n.split(' ').map(dedup));
  for (const bad of BLOCKLIST) {
    if (bad.includes(' ')) {
      if (n.includes(bad)) return { allowed: false, reason: 'abusive language', source: 'filter' };
    } else if (!SUBSTRING_OK.has(bad)) {
      // whole words only, so "grapes", "Dickson" and "grandstand" stay allowed
      if (words.has(dedup(bad)) || words.has(`${dedup(bad)}s`)) {
        return { allowed: false, reason: 'abusive language', source: 'filter' };
      }
    } else if (words.has(dedup(bad)) || dedup(squashed).includes(dedup(bad))) {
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
  if (/(https?:\/\/|www\.)\S+/i.test(text)) return { allowed: false, reason: 'links are not allowed', source: 'filter' };
  if (!llm?.available) return local;
  try {
    const out = await llm.complete({ system: SYSTEM, user: text, maxTokens: 3, temperature: 0, timeoutMs: 1500 });
    if (/BLOCK/i.test(out)) return { allowed: false, reason: 'message violates chat guidelines', source: 'ai' };
    return { allowed: true, source: 'ai' };
  } catch {
    return local;
  }
}
