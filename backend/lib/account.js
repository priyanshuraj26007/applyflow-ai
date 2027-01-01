// ==========================================
// ACCOUNT — "Sign in with Google" finds the tester's data
// ==========================================
// Data still lives in one space per tester ID (lib/store.js). The Google account is
// what finds that space again: after a reinstall, on a new laptop or another browser.
//   shared "_accounts"  "google-<sub>":     { user, email, linkedAt }   who owns this Google account
//   tester's space      "account":          { sub, email, linkedAt }    which Google account this is
//   shared "_signin"    "signin-<attempt>": { requester, user, email, createdAt }
//     the one-time hand-over to the install that started the sign-in. The attempt ID is
//     made by that install and never appears in a URL; only that install (same tester
//     ID) can collect it, once, within 10 minutes.
// `sub` is Google's permanent account number (an email address can change). It comes
// from the ID token that the server receives straight from Google's token endpoint over
// TLS, so it can be trusted without checking the token's signature (OpenID Connect 3.1.3.7).
// One Google account = one ApplyFlow account = the Gmail that sends its applications.
import { readJson, updateJson, deleteJson } from "./store.js";
import { currentUserId, runAsUser } from "./context.js";

const ACCOUNTS = { user: "_accounts" };
const HANDOFFS = { user: "_signin" };
const SUB_RE = /^[A-Za-z0-9_-]{1,255}$/;
export const ATTEMPT_RE = /^[A-Za-z0-9_-]{22,64}$/;
const HANDOFF_TTL_MS = 10 * 60 * 1000;

export class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function accountStatus() {
  const saved = await readJson("account", null);
  return { signedIn: Boolean(saved?.sub), email: saved?.email || null, linkedAt: saved?.linkedAt || null };
}

/** The Google identity in an ID token from Google's token endpoint. */
export function identityFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"));
    const sub = typeof payload.sub === "string" && SUB_RE.test(payload.sub) ? payload.sub : null;
    return { sub, email: typeof payload.email === "string" ? payload.email : null };
  } catch {
    return { sub: null, email: null };
  }
}

/**
 * Which tester space this Google account belongs to. The first time, it is linked to the
 * space of the install that signed in (so an existing tester keeps their data).
 * Refuses a different Google account than the one this space is already linked to.
 */
export async function resolveAccount({ requester, sub, email }) {
  if (!sub) throw new AccountError("NO_GOOGLE_ACCOUNT", "Google didn't say which account you signed in with. Please try again.", 502);
  const mine = await runAsUser(requester, () => readJson("account", null));
  if (mine?.sub && mine.sub !== sub) {
    throw new AccountError("WRONG_GOOGLE_ACCOUNT",
      `You're signed in to ApplyFlow as ${mine.email || "another Google account"}. Connect that Gmail, or sign out of ApplyFlow first to use ${email || "this one"}.`, 409);
  }
  const now = new Date().toISOString();
  const owner = await updateJson(`google-${sub}`, null, (current) => current?.user
    ? { value: { ...current, email: email || current.email }, result: current.user }
    : { value: { user: requester, email, linkedAt: now }, result: requester }, ACCOUNTS);
  await runAsUser(owner, () => updateJson("account", null, (current) => ({
    value: { sub, email: email || current?.email || null, linkedAt: current?.linkedAt || now }, result: null
  })));
  return owner;
}

/** Leave the result of a sign-in for the install that started it. */
export async function recordHandoff(attempt, { requester, user, email }) {
  if (!ATTEMPT_RE.test(attempt || "")) return;
  await updateJson(`signin-${attempt}`, null, () => ({
    value: { requester, user, email, createdAt: Date.now() }, result: null
  }), HANDOFFS);
}

/** Collect a finished sign-in (once). Null = not finished yet, expired, or not this install's. */
export async function collectHandoff(attempt) {
  if (!ATTEMPT_RE.test(attempt || "")) throw new AccountError("BAD_ATTEMPT", "Please start the sign-in again.");
  const entry = await readJson(`signin-${attempt}`, null, HANDOFFS);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > HANDOFF_TTL_MS) {
    await deleteJson(`signin-${attempt}`, HANDOFFS);
    return null;
  }
  if (entry.requester !== currentUserId()) return null;
  await deleteJson(`signin-${attempt}`, HANDOFFS);
  return { user: entry.user, email: entry.email };
}
