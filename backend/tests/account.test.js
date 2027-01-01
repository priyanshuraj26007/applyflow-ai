// "Sign in with Google": the Google account finds the tester's data again.
// Fake Google token endpoint and a throw-away data folder. No real Google call.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.APPLYFLOW_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "applyflow-account-test-"));
process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.PUBLIC_URL = "https://applyflow.example";
process.env.VERCEL = "1"; // don't start the real server on port 3000
process.env.SUPABASE_URL = ""; // never the real database

const { runAsUser } = await import("../lib/context.js");
const { updateJson, readJson } = await import("../lib/store.js");
const { default: app } = await import("../server.js");

// ---- Fake Google: the token endpoint answers for whichever account "signs in" ----
let google = { sub: "1001", email: "asha@gmail.com" };
let tokenCalls = 0;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const u = String(url?.url || url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, options);
  if (u.includes("oauth2.googleapis.com/token")) {
    tokenCalls++;
    return new Response(JSON.stringify({
      access_token: `access-${google.sub}`, refresh_token: `refresh-${google.sub}-${tokenCalls}`, expires_in: 3600,
      scope: "openid email https://www.googleapis.com/auth/gmail.send",
      id_token: `${b64({ alg: "none" })}.${b64({ sub: google.sub, email: google.email })}.sig`
    }), { status: 200 });
  }
  throw new Error(`unexpected fetch ${u}`);
};

let http, base;
before(async () => {
  http = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${http.address().port}`;
});
after(() => http.close());

const id = (c) => c.repeat(43);
const attemptId = () => `att_${Math.random().toString(36).slice(2)}${"x".repeat(24)}`;
const api = async (tester, method, url, body) => {
  const res = await realFetch(`${base}${url}`, {
    method, headers: { "X-ApplyFlow-User": tester, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: await res.json() };
};
/** Google sends the browser back to the callback with the state from the sign-in URL. */
async function googleRedirect(url) {
  const state = new URL(url).searchParams.get("state");
  const res = await realFetch(`${base}/auth/google/callback?code=c0de&state=${encodeURIComponent(state)}`);
  return { status: res.status, html: await res.text() };
}
/** The whole "Sign in with Google" flow for one install. Returns the collected result. */
async function signIn(tester, as = google) {
  google = as;
  const attempt = attemptId();
  const start = await api(tester, "POST", "/api/account/signin", { attempt });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const back = await googleRedirect(start.body.url);
  const result = await api(tester, "POST", "/api/account/signin/result", { attempt });
  return { ...result.body, page: back, attempt };
}

test("a new install signs in: a new account, signed in, Gmail connected", async () => {
  const A = id("a");
  assert.equal((await api(A, "GET", "/api/account")).body.account.signedIn, false);
  const r = await signIn(A, { sub: "1001", email: "asha@gmail.com" });
  assert.equal(r.done, true);
  assert.equal(r.user, A, "first sign-in keeps this install's own space");
  assert.match(r.page.html, /Signed in as asha@gmail\.com/);
  const account = (await api(A, "GET", "/api/account")).body.account;
  assert.deepEqual([account.signedIn, account.email], [true, "asha@gmail.com"]);
  assert.equal((await runAsUser(A, () => readJson("gmail-tokens", null))).email, "asha@gmail.com");
});

test("after a reinstall, signing in with the same Google account brings the same data back", async () => {
  const OLD = id("b"), NEW = id("c");
  await signIn(OLD, { sub: "2002", email: "ravi@gmail.com" });
  await runAsUser(OLD, () => updateJson("applications", {}, () => ({ value: { applications: [{ id: "keep-me", history: [] }] } })));

  const r = await signIn(NEW, { sub: "2002", email: "ravi@gmail.com" });
  assert.equal(r.user, OLD, "the new install is handed the account's space");
  // the new install now uses OLD's ID: it sees the data
  const apps = (await api(r.user, "GET", "/api/applications")).body.applications;
  assert.deepEqual(apps.map(a => a.id), ["keep-me"]);
  assert.equal((await runAsUser(OLD, () => readJson("gmail-tokens", null))).email, "ravi@gmail.com", "tokens saved in the account's space");
});

test("an existing tester's data is linked on their first sign-in", async () => {
  const T = id("d");
  await runAsUser(T, () => updateJson("applications", {}, () => ({ value: { applications: [{ id: "mine", history: [] }] } })));
  const r = await signIn(T, { sub: "3003", email: "tester@gmail.com" });
  assert.equal(r.user, T);
  assert.deepEqual((await api(T, "GET", "/api/applications")).body.applications.map(a => a.id), ["mine"]);
});

test("two Google accounts never share data", async () => {
  const X = id("e"), Y = id("f");
  const rx = await signIn(X, { sub: "4004", email: "x@gmail.com" });
  const ry = await signIn(Y, { sub: "5005", email: "y@gmail.com" });
  assert.notEqual(rx.user, ry.user);
});

test("the hand-over works once, only for the install that started it", async () => {
  const S = id("g"), SNOOP = id("h");
  google = { sub: "6006", email: "s@gmail.com" };
  const attempt = attemptId();
  const start = await api(S, "POST", "/api/account/signin", { attempt });
  assert.ok(!start.body.url.includes(S), "the tester ID is never in the sign-in URL");
  await googleRedirect(start.body.url);
  assert.equal((await api(SNOOP, "POST", "/api/account/signin/result", { attempt })).body.done, false, "another install can't collect it");
  const mine = await api(S, "POST", "/api/account/signin/result", { attempt });
  assert.equal(mine.body.done, true);
  assert.equal((await api(S, "POST", "/api/account/signin/result", { attempt })).body.done, false, "only once");
  assert.equal((await api(S, "POST", "/api/account/signin/result", { attempt: "bad" })).status, 400);
  assert.equal((await api(S, "POST", "/api/account/signin", { attempt: "short" })).status, 400);
});

test("not finished yet: the install keeps waiting", async () => {
  const W = id("i");
  const attempt = attemptId();
  await api(W, "POST", "/api/account/signin", { attempt });
  assert.equal((await api(W, "POST", "/api/account/signin/result", { attempt })).body.done, false);
});

test("reconnecting Gmail with a different Google account is refused, and nothing changes", async () => {
  const R = id("j");
  await signIn(R, { sub: "7007", email: "right@gmail.com" });
  const before = await runAsUser(R, () => readJson("gmail-tokens", null));

  google = { sub: "8008", email: "other@gmail.com" };
  const { body } = await api(R, "POST", "/api/gmail/connect");
  const back = await googleRedirect(body.url);
  assert.equal(back.status, 409);
  assert.match(back.html, /signed in to ApplyFlow as right@gmail\.com/);
  assert.deepEqual(await runAsUser(R, () => readJson("gmail-tokens", null)), before, "tokens untouched");
  assert.equal((await api(R, "GET", "/api/account")).body.account.email, "right@gmail.com");

  // the other Google account was not linked anywhere: a fresh install gets its own space
  const fresh = id("k");
  assert.equal((await signIn(fresh, { sub: "8008", email: "other@gmail.com" })).user, fresh);
});

test("reconnecting Gmail with the same Google account keeps the account and renews sending", async () => {
  const Q = id("l");
  await signIn(Q, { sub: "9009", email: "q@gmail.com" });
  google = { sub: "9009", email: "q@gmail.com" };
  const { body } = await api(Q, "POST", "/api/gmail/connect");
  assert.equal((await googleRedirect(body.url)).status, 200);
  assert.match((await runAsUser(Q, () => readJson("gmail-tokens", null))).refresh_token, /^refresh-9009-/);
});
