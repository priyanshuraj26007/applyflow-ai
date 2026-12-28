// "Connected" must mean Google still accepts the sign-in — with a fake Google.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.APPLYFLOW_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "applyflow-gmail-test-"));
process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";

const { runAsUser } = await import("../lib/context.js");
const { updateJson, readJson } = await import("../lib/store.js");
const gmail = await import("../lib/gmail.js");

const as = (fn) => runAsUser("g".repeat(43), fn);
const saveTokens = (value) => as(() => updateJson("gmail-tokens", null, () => ({ value, result: null })));
const savedTokens = () => as(() => readJson("gmail-tokens", null));
const status = () => as(() => gmail.getStatus());
const reply = (code, body) => async () => new Response(JSON.stringify(body), { status: code });

const expired = {
  refresh_token: "r", access_token: "old", expiry: Date.now() - 1000,
  email: "me@example.com", connectedAt: "2026-11-28T00:00:00.000Z"
};
let calls, google, onSend;
globalThis.fetch = async (url) => {
  if (String(url).includes("gmail.googleapis.com")) return onSend();
  assert.match(String(url), /oauth2\.googleapis\.com\/token/);
  calls++;
  return google();
};
beforeEach(() => { calls = 0; google = reply(200, { access_token: "new", expires_in: 3600 }); });

test("expired sign-in → not connected, asks to reconnect, and Google is asked only once", async () => {
  await saveTokens(expired);
  google = reply(400, { error: "invalid_grant" });
  const s = await status();
  assert.deepEqual([s.connected, s.needsReconnect, s.email, s.connectedAt], [false, true, "me@example.com", null]);
  assert.equal((await status()).needsReconnect, true);
  assert.equal(calls, 1);
});

test("working sign-in → connected; Google is asked only when the access token ran out", async () => {
  await saveTokens(expired);
  assert.equal((await status()).connected, true);
  assert.equal((await status()).connected, true);
  assert.equal(calls, 1);
  assert.equal((await savedTokens()).access_token, "new");
});

test("Google unreachable or failing → keeps the last known answer", async () => {
  await saveTokens(expired);
  google = async () => { throw new Error("network down"); };
  assert.equal((await status()).connected, true);
  google = reply(500, {});
  assert.equal((await status()).connected, true);
  assert.equal((await savedTokens()).needsReconnect, undefined);
});

test("never connected → no call to Google, no 'reconnect' message", async () => {
  await saveTokens({});
  const s = await status();
  assert.deepEqual([s.connected, s.needsReconnect, calls], [false, false, 0]);
});

test("reconnecting while an old check is running keeps the new sign-in", async () => {
  await saveTokens(expired);
  const fresh = { ...expired, refresh_token: "r2", access_token: "a2", expiry: Date.now() + 3600e3 };
  google = async () => { await saveTokens(fresh); return reply(400, { error: "invalid_grant" })(); };
  await status();
  assert.deepEqual(await savedTokens(), fresh);
  assert.equal((await status()).connected, true);
});

test("Gmail refuses a send → the next status check asks Google again", async () => {
  await saveTokens({ ...expired, expiry: Date.now() + 3600e3 });
  onSend = reply(401, {});
  google = reply(400, { error: "invalid_grant" });
  await assert.rejects(as(() => gmail.sendEmail({ to: "hr@acme.com", subject: "Hi", body: "Hello" })), { code: "GMAIL_RECONNECT" });
  assert.equal((await status()).needsReconnect, true);
});
