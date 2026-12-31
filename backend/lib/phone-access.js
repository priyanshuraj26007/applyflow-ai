// ==========================================
// PHONE ACCESS — the private link that opens the tester's applications on their phone
// ==========================================
// The tester makes the link in Settings. The key is in the link's #fragment, so it never
// reaches server logs; the phone page keeps it and sends it as a bearer token. Only its
// SHA-256 hash is stored, and the tester ID never leaves ApplyFlow. One link per tester;
// a new link replaces the old one.
//   tester's space   "phone":       { keyHash, hint, createdAt, lastUsedAt, canSend }
//   shared "_phone"  "key-<hash>":  { user }
// Without canSend the link can look, change a status, move or cancel an already-approved
// scheduled email and reconnect Gmail. Sending a draft, scheduling a draft and rewriting
// one need canSend, which starts OFF and can only be switched on in the extension.
import crypto from "node:crypto";
import { readJson, updateJson, deleteJson } from "./store.js";
import { currentUserId, runAsUser } from "./context.js";

const SHARED = { user: "_phone" };
const KEY_RE = /^afphone_[A-Za-z0-9_-]{43}$/;
const LAST_USED_EVERY_MS = 5 * 60 * 1000;

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

export async function phoneStatus() {
  const saved = await readJson("phone", {});
  return {
    connected: Boolean(saved.keyHash),
    createdAt: saved.createdAt || null,
    lastUsedAt: saved.lastUsedAt || null,
    canSend: Boolean(saved.keyHash && saved.canSend)
  };
}

/** Make a new key (shown once, inside the link). Any earlier link stops working. */
export async function createPhoneKey() {
  const key = `afphone_${crypto.randomBytes(32).toString("base64url")}`;
  const keyHash = hashKey(key);
  const user = currentUserId();
  await updateJson(`key-${keyHash}`, null, () => ({ value: { user }, result: null }), SHARED);
  const oldHash = await updateJson("phone", {}, (current) => ({
    value: { keyHash, hint: `…${key.slice(-4)}`, createdAt: new Date().toISOString(), lastUsedAt: null, canSend: false },
    result: current.keyHash || null
  }));
  if (oldHash) await deleteJson(`key-${oldHash}`, SHARED);
  return key;
}

export async function revokePhoneKey() {
  const oldHash = await updateJson("phone", {}, (current) => ({ value: {}, result: current.keyHash || null }));
  if (oldHash) await deleteJson(`key-${oldHash}`, SHARED);
}

/** Switch sending from the phone on or off (only from the extension's Settings). */
export async function setPhoneSending(on) {
  await updateJson("phone", {}, (current) => ({
    value: current.keyHash ? { ...current, canSend: on === true } : current, result: null
  }));
  return phoneStatus();
}

/** Which tester does this key belong to? Null = unknown or cancelled key. */
export async function testerForPhoneKey(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) return null;
  const keyHash = hashKey(key);
  const entry = await readJson(`key-${keyHash}`, null, SHARED);
  if (!entry?.user) return null;
  // The tester's own document decides: a replaced key is refused even if its entry is still there.
  const saved = await runAsUser(entry.user, () => readJson("phone", {}));
  return saved.keyHash === keyHash ? entry.user : null;
}

/** Remember when the phone page was last opened (at most one write every 5 minutes). */
export async function notePhoneUse() {
  const saved = await readJson("phone", {});
  if (!saved.keyHash || Date.now() - Date.parse(saved.lastUsedAt || 0) < LAST_USED_EVERY_MS) return;
  await updateJson("phone", {}, (current) => ({
    value: current.keyHash ? { ...current, lastUsedAt: new Date().toISOString() } : current, result: null
  }));
}
