// ==========================================
// WHO THE EMAIL IS FOR — the greeting and the CC addresses
// ==========================================
// Plain code, no AI:
//  - The person who shared a post is often not the person who reads the email. A name is
//    used in the greeting only if it matches the address; otherwise "Hi Team <Company>,".
//  - CC addresses are only ever copied from the post (where it asks for a CC) or typed
//    by the user. They are always shown before sending.

const MAX_CC = 10;
const EMAIL = "[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+";
const EMAILS = `${EMAIL}(?:\\s*(?:,|;|&|/|\\band\\b)\\s*${EMAIL})*`;
// "keep hr@x.com in CC"
const BEFORE_CC = new RegExp(`(${EMAILS})\\s*(?:in|on|as)\\s+(?:the\\s+|your\\s+)?cc\\b`, "gi");
// "CC: hr@x.com", "keep in CC hr@x.com", "cc'ing hr@x.com" (same sentence)
const AFTER_CC = new RegExp(`\\bcc(?:['’]?(?:ed|ing|d))?\\b(?:\\s*[:\\-–—]\\s*|[^@\\n.!?;,]{0,40}?[\\s(<])(${EMAILS})`, "gi");

/** A list or "a@x.com, b@x.com" → tidy list without repeats and without the main recipient. */
export function cleanCc(value, to = "") {
  const parts = (Array.isArray(value) ? value : String(value || "").split(/[\s,;]+/))
    .filter(v => typeof v === "string").map(v => v.trim().slice(0, 200)).filter(Boolean);
  const seen = new Set([String(to || "").trim().toLowerCase()]);
  return parts.filter(p => !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase())).slice(0, MAX_CC);
}

/** Addresses the post asks people to put in CC. */
export function ccFromPost(postText, to = "") {
  const found = [];
  const collect = (all, list) => { found.push(...list.match(new RegExp(EMAIL, "g"))); return " "; };
  // Remove "x in CC" first, so an unrelated address after it is not taken for a CC.
  String(postText || "").replace(BEFORE_CC, collect).replace(AFTER_CC, collect);
  return cleanCc(found, to);
}

// ------------------------------------------
// Greeting
// ------------------------------------------
const letters = (v) => v.normalize("NFKD").replace(/[^A-Za-z]/g, "").toLowerCase();
const squash = (v) => v.replace(/(.)\1+/g, "$1"); // "Aayush" and "ayush@" are the same name
const TITLES = /^(mr|mrs|ms|miss|dr|prof|ca|er|adv|md|mohd|cs)$/;

/** "Bharath R. — YesMadam" → ["Bharath", "R."] */
function nameParts(name) {
  return String(name || "").split(/\s[—–|-]\s|[,(|@•]/)[0].trim().split(/\s+/)
    .filter(p => letters(p) && !TITLES.test(letters(p)));
}

/** Does this address clearly belong to this person? "a.sharma@" fits Amit Sharma; "rahul.sharma@" doesn't. */
export function nameFitsAddress(name, address) {
  const parts = nameParts(name).map(p => squash(letters(p)));
  if (!parts.length) return false;
  const chunks = String(address || "").split("@")[0].split(/[^A-Za-z]+/).filter(Boolean).map(c => squash(c.toLowerCase()));
  const surname = parts.length > 1 ? parts.at(-1) : null;
  const given = (surname ? parts.slice(0, -1) : parts).filter(p => p.length >= 3);
  // A chunk may be the name, or the name joined with other parts / initials ("sourabhjaiswal", "aditig").
  const pieces = [...new Set([...parts, ...parts.map(p => p[0])])].sort((a, b) => b.length - a.length).join("|");
  const madeOfName = new RegExp(`^(?:${pieces})+$`);

  if (chunks.some(c => given.some(g => (madeOfName.test(c) && c.includes(g)) || (c.length >= 4 && g.startsWith(c))))) return true;
  if (!surname || surname.length < 3) return false;
  // Surname only: the rest may only be this person's initials.
  const initial = parts[0][0];
  return chunks.some(c => c === surname || c === initial + surname || c === surname + initial)
    && chunks.every(c => c.includes(surname) || c === initial);
}

const shortCompany = (company) => String(company || "").replace(/[\r\n]+/g, " ")
  .replace(/[\s,]+(private limited|pvt\.? ltd\.?|limited|ltd\.?|llp|inc\.?)$/i, "").trim().slice(0, 80);

/** Who to greet: a first name, "Team <Company>" or "Team". */
export function whoToGreet({ recruiter, company, to }) {
  const [first] = nameParts(recruiter).filter(p => letters(p).length > 1);
  if (first && (!to || nameFitsAddress(recruiter, to))) return first;
  return `Team ${shortCompany(company)}`.trim();
}

const SALUTATION = /^(hi|hello|hey|dear|greetings|good (?:morning|afternoon|evening|day))\b[\s,]*/i;
const NEUTRAL = /\b(sir|madam|ma'?am|hiring|recruit\w*|recruitment|talent|hr|everyone|all|there|concern)\b/i;

/**
 * Correct the first line of an email if it greets somebody else.
 * keepOtherNames: the user may have asked for that name, so only replace the poster's.
 */
export function fixGreeting(body, { recruiter, company, to, keepOtherNames = false }) {
  const [line, ...rest] = String(body || "").split("\n");
  const greeting = line.trim();
  const isGreeting = greeting.length <= 100 && (SALUTATION.test(greeting) || /^team\b.*,$/i.test(greeting));
  if (!isGreeting) return body;

  const hello = SALUTATION.exec(greeting)?.[1];
  const name = greeting.replace(SALUTATION, "").replace(/[\s,!.:]+$/, "");
  const who = whoToGreet({ recruiter, company, to });
  const isTeam = /^(the\s+)?team\b|\bteam$/i.test(name);
  if (hello && isTeam && who.startsWith("Team")) return body;
  if (hello && !isTeam) {
    if (!name || NEUTRAL.test(name)) return body;
    const poster = nameParts(recruiter).map(letters);
    const greetsPoster = name.split(/\s+/).some(w => letters(w).length > 1 && poster.includes(letters(w)));
    if (to ? nameFitsAddress(name, to) : greetsPoster) return body;
    if (greetsPoster && !who.startsWith("Team")) return body; // the poster's address, e.g. by surname
    if (keepOtherNames && !greetsPoster) return body;
  }
  return [`${hello || "Hi"} ${who},`, ...rest].join("\n");
}
