// ==========================================
// MUSE ACCESS — the private key that lets the tester's Muse agent use ApplyFlow
// ==========================================
// The tester makes the key in Settings and gives it to Muse through Muse's secure
// prompt. Only its SHA-256 hash is stored, so the key can't be read back, and the
// tester ID never leaves ApplyFlow. One key per tester; a new key replaces the old one.
//   tester's space  "muse":        { keyHash, hint, createdAt, lastUsedAt, realSending }
//   shared "_muse"  "key-<hash>":  { user }
// realSending starts OFF ("practice mode"): Muse often tries every tool when it first
// connects, and that must never email a recruiter. Only the tester can switch it on,
// in the extension; no Muse tool can.
import crypto from "node:crypto";
import { readJson, updateJson, deleteJson } from "./store.js";
import { currentUserId, runAsUser } from "./context.js";

const SHARED = { user: "_muse" };
const KEY_RE = /^afmuse_[A-Za-z0-9_-]{43}$/;
const LAST_USED_EVERY_MS = 5 * 60 * 1000;

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

export async function museStatus() {
  const saved = await readJson("muse", {});
  return {
    connected: Boolean(saved.keyHash),
    hint: saved.hint || null,
    createdAt: saved.createdAt || null,
    lastUsedAt: saved.lastUsedAt || null,
    realSending: Boolean(saved.keyHash && saved.realSending)
  };
}

/** Make a new key (shown once). Any earlier key stops working. */
export async function createMuseKey() {
  const key = `afmuse_${crypto.randomBytes(32).toString("base64url")}`;
  const keyHash = hashKey(key);
  const user = currentUserId();
  await updateJson(`key-${keyHash}`, null, () => ({ value: { user }, result: null }), SHARED);
  const oldHash = await updateJson("muse", {}, (current) => ({
    value: { keyHash, hint: `…${key.slice(-4)}`, createdAt: new Date().toISOString(), lastUsedAt: null, realSending: false },
    result: current.keyHash || null
  }));
  if (oldHash) await deleteJson(`key-${oldHash}`, SHARED);
  return key;
}

export async function revokeMuseKey() {
  const oldHash = await updateJson("muse", {}, (current) => ({ value: {}, result: current.keyHash || null }));
  if (oldHash) await deleteJson(`key-${oldHash}`, SHARED);
}

export async function setRealSending(on) {
  await updateJson("muse", {}, (current) => ({
    value: current.keyHash ? { ...current, realSending: on === true } : current, result: null
  }));
  return museStatus();
}

/** Which tester does this key belong to? Null = unknown or cancelled key. */
export async function testerForMuseKey(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) return null;
  const keyHash = hashKey(key);
  const entry = await readJson(`key-${keyHash}`, null, SHARED);
  if (!entry?.user) return null;
  // The tester's own document decides: a replaced key is refused even if its entry is still there.
  const saved = await runAsUser(entry.user, () => readJson("muse", {}));
  return saved.keyHash === keyHash ? entry.user : null;
}

/** Remember when Muse last used the key (at most one write every 5 minutes). */
export async function noteMuseUse() {
  const saved = await readJson("muse", {});
  if (!saved.keyHash || Date.now() - Date.parse(saved.lastUsedAt || 0) < LAST_USED_EVERY_MS) return;
  await updateJson("muse", {}, (current) => ({
    value: current.keyHash ? { ...current, lastUsedAt: new Date().toISOString() } : current, result: null
  }));
}
