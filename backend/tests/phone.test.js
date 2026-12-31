// Phone link: private key, what it shows, what it may change, and sending behind its own switch.
// Fake AI (Groq), fake Gmail and a throw-away data folder. No real email or AI call.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.APPLYFLOW_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "applyflow-phone-test-"));
process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.PUBLIC_URL = "https://applyflow.example";
process.env.VERCEL = "1"; // don't start the real server on port 3000
process.env.SUPABASE_URL = ""; // never the real database

const { runAsUser } = await import("../lib/context.js");
const { updateJson, readJson, writeFile } = await import("../lib/store.js");
const { getApplication, hashPost } = await import("../lib/applications.js");
const { _setGroqFetchForTests } = await import("../lib/groq.js");
const access = await import("../lib/phone-access.js");
const { default: app } = await import("../server.js");
delete process.env.GEMINI_API_KEY; // server.js loads .env: never use real AI keys here
delete process.env.GROQ_API_KEY;

const ME = "p".repeat(43);
const OTHER = "o".repeat(43);
const R1 = "11111111-2222-3333-4444-555555555555";
const R2 = "22222222-2222-3333-4444-555555555555";
const as = (fn, user = ME) => runAsUser(user, fn);
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();

// ---- Fake AI ----
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
_setGroqFetchForTests(async (url, options) => {
  const prompt = JSON.parse(options.body).messages.map(m => m.content).join("\n");
  let content;
  if (prompt.includes("THIS IS A REWRITE")) content = `Subject: Shorter subject\n\nHi Asha,\n\nREWRITTEN ${words(25)}\n\nELIGIBILITY: none`;
  else if (prompt.includes("FILLING IN THE SKELETON")) content = `Subject: Application for Analyst\n\nHi Asha,\n\nORIGINAL ${words(60)}\n\nELIGIBILITY: none`;
  else content = JSON.stringify({ rankings: [
    { resumeId: R1, score: 80, reasons: [], missingSkills: [], relevantHighlights: [] },
    { resumeId: R2, score: 70, reasons: [], missingSkills: [], relevantHighlights: [] }
  ] });
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), { status: 200 });
});

// ---- Fake Google ----
const realFetch = globalThis.fetch;
let sent = [];
globalThis.fetch = async (url, options) => {
  const u = String(url?.url || url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, options);
  if (u.includes("gmail.googleapis.com")) {
    sent.push(String(options.body));
    return new Response(JSON.stringify({ id: `msg-${sent.length}`, threadId: "t" }), { status: 200 });
  }
  if (u.includes("oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "a", expires_in: 3600 }), { status: 200 });
  throw new Error(`unexpected fetch ${u}`);
};

// ---- Data ----
const POST = (id) => `Asha Rao is hiring an Analyst at Acme (${id}). SQL needed. Send your resume to asha@acme.com today please.`;
const record = (id, extra = {}) => ({
  id, postText: POST(id), postHash: hashPost(POST(id)),
  job: { jobTitle: `Analyst ${id}`, company: "Acme", email: "asha@acme.com", recruiter: "Asha Rao", isHiringPost: true, skills: [], requirements: [] },
  status: "Ready to Apply", resumeId: R1,
  email: { to: "asha@acme.com", subject: `Application ${id}`, body: `Hi Asha,\n\nSECRET BODY ${id} ${words(30)}` },
  history: [], detectedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra
});
const scheduled = (h = 3) => ({ status: "Scheduled", statusBeforeSchedule: "Ready to Apply", schedule: { jobId: `j-${h}`, sendAt: inHours(h), status: "scheduled", error: null } });

async function setUp(user, applications) {
  await as(async () => {
    await updateJson("applications", {}, () => ({ value: { applications } }));
    await updateJson("settings", {}, () => ({ value: { senderName: "Me Myself", groqApiKey: "gsk_" + "x".repeat(40) } }));
    await updateJson("gmail-tokens", null, () => ({ value: {
      refresh_token: "r", access_token: "a", expiry: Date.now() + 3600e3, email: "me@example.com", connectedAt: new Date().toISOString()
    } }));
    await updateJson("resumes", { resumes: [] }, () => ({ value: { resumes: [R1, R2].map((id, i) => ({
      id, label: i ? "Business" : "Data", originalName: `cv${i}.pdf`, text: "x", hash: id, profile: { name: "Me" }, analysisStatus: "done"
    })) } }));
    await writeFile(`${R1}.pdf`, Buffer.from("%PDF-1.4 one"));
    await writeFile(`${R2}.pdf`, Buffer.from("%PDF-1.4 two"));
  }, user);
}

let http, base, key;
before(async () => {
  http = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${http.address().port}`;
});
after(() => http.close());
beforeEach(async () => {
  sent = [];
  await setUp(ME, []);
  key = await as(() => access.createPhoneKey());
});

const phone = async (url, { k = key, method = "GET", body } = {}) => {
  const res = await realFetch(`${base}${url}`, {
    method, headers: { ...(k ? { Authorization: `Bearer ${k}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const allowSending = () => as(() => access.setPhoneSending(true));

// ------------------------------------------
// The link
// ------------------------------------------
test("the key: only a hash is stored, and wrong keys or tester IDs don't open anything", async () => {
  assert.match(key, /^afphone_[A-Za-z0-9_-]{43}$/);
  assert.equal(await access.testerForPhoneKey(key), ME);
  assert.ok(!JSON.stringify(await as(() => readJson("phone", {}))).includes(key));
  for (const k of [null, ME, `afphone_${"x".repeat(43)}`, "afmuse_" + "y".repeat(43)]) {
    const r = await phone("/phone-api/applications", { k });
    assert.equal(r.status, 401, `key ${k}`);
    assert.equal(r.body.errorCode, "BAD_PHONE_LINK");
  }
  assert.equal((await phone("/phone-api/applications")).status, 200);
});

test("a new link replaces the old one and switches sending off again; turning it off stops it", async () => {
  await allowSending();
  const second = await as(() => access.createPhoneKey());
  assert.equal(await access.testerForPhoneKey(key), null, "the old link stops working");
  assert.equal((await as(() => access.phoneStatus())).canSend, false, "sending starts off for a new link");
  await as(() => access.revokePhoneKey());
  assert.equal(await access.testerForPhoneKey(second), null);
});

test("the phone key doesn't work on the extension's API", async () => {
  const res = await realFetch(`${base}/api/applications`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(res.status, 401);
});

// ------------------------------------------
// What it shows
// ------------------------------------------
test("the list: status, schedule, resume and duplicates, but never the post or the email text", async () => {
  await setUp(ME, [
    record("a1", scheduled()),
    record("a2", { status: "Interview", appliedAt: inHours(-30), sentMessageId: "m1" }),
    record("a3", { schedule: { jobId: "j3", sendAt: inHours(-1), status: "failed", error: "Gmail needs reconnecting" } }),
    record("a4", { postText: POST("a2"), postHash: hashPost(POST("a2")), job: { jobTitle: "Analyst a2", company: "Acme" }, email: null })
  ]);
  await setUp(OTHER, [record("b1")]);
  const r = await phone("/phone-api/applications");
  assert.equal(r.headers.get("cache-control"), "no-store");
  const apps = r.body.applications;
  assert.deepEqual(apps.map(a => a.id).sort(), ["a1", "a2", "a3", "a4"], "only the link owner's applications");
  assert.ok(!JSON.stringify(apps).includes("SECRET"), "no email body");
  assert.ok(!JSON.stringify(apps).includes("SQL needed"), "no post text");
  const by = Object.fromEntries(apps.map(a => [a.id, a]));
  assert.equal(by.a1.schedule.status, "scheduled");
  assert.equal(by.a2.resume, "Data");
  assert.equal(by.a3.schedule.error, "Gmail needs reconnecting");
  assert.equal(by.a4.alreadyAppliedAt, by.a2.appliedAt, "same post as a sent one: flagged");
  assert.equal(by.a2.alreadyAppliedAt, null, "the sent one itself isn't flagged");
  assert.equal(r.body.canSend, false);
  assert.ok(!r.body.statuses.includes("Scheduled"));
});

test("one application: the full email and its approval code; another tester's is not found", async () => {
  await setUp(ME, [record("d1")]);
  await setUp(OTHER, [record("d2")]);
  const r = await phone("/phone-api/applications/d1");
  assert.match(r.body.application.email.body, /SECRET BODY d1/);
  assert.match(r.body.application.code, /^[0-9a-f]{12}$/);
  assert.equal(r.body.gmail.connected, true);
  assert.deepEqual(r.body.resumes.map(x => x.label), ["Data", "Business"]);
  assert.equal((await phone("/phone-api/applications/d2")).status, 404);
});

// ------------------------------------------
// Always allowed
// ------------------------------------------
test("status: mark Interview; a scheduled one must be cancelled first; Scheduled can't be set by hand", async () => {
  await setUp(ME, [record("s1", { status: "Applied", appliedAt: inHours(-5) }), record("s2", scheduled())]);
  const ok = await phone("/phone-api/applications/s1/status", { method: "PATCH", body: { status: "Interview" } });
  assert.equal(ok.body.application.status, "Interview");
  assert.equal((await as(() => getApplication("s1"))).status, "Interview");
  const blocked = await phone("/phone-api/applications/s2/status", { method: "PATCH", body: { status: "Rejected" } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.errorCode, "SCHEDULED");
  assert.equal((await phone("/phone-api/applications/s1/status", { method: "PATCH", body: { status: "Scheduled" } })).body.errorCode, "BAD_STATUS");
});

test("reschedule: the same email at a new time; times outside 1 minute to 6 days are refused", async () => {
  await setUp(ME, [record("r1", scheduled(3))]);
  const at = inHours(26);
  const r = await phone("/phone-api/applications/r1/reschedule", { method: "POST", body: { sendAt: at } });
  assert.equal(r.status, 200);
  const saved = await as(() => getApplication("r1"));
  assert.equal(saved.schedule.sendAt, at);
  assert.equal(saved.schedule.status, "scheduled");
  assert.match(saved.email.body, /SECRET BODY r1/, "same email");
  for (const sendAt of [inHours(-1), inHours(24 * 7), "soon"]) {
    assert.equal((await phone("/phone-api/applications/r1/reschedule", { method: "POST", body: { sendAt } })).body.errorCode, "BAD_TIME", sendAt);
  }
  assert.equal(sent.length, 0, "nothing sent");
});

test("a failed send can be tried again, or forgotten; the draft is kept", async () => {
  const failed = { schedule: { jobId: "jf", sendAt: inHours(-2), status: "failed", error: "Gmail needs reconnecting" } };
  await setUp(ME, [record("f1", failed), record("f2", failed)]);
  const retry = await phone("/phone-api/applications/f1/reschedule", { method: "POST", body: { sendAt: inHours(1) } });
  assert.equal(retry.body.application.schedule.status, "scheduled");
  const forget = await phone("/phone-api/applications/f2/schedule", { method: "DELETE" });
  assert.equal(forget.body.result, "cancelled");
  const saved = await as(() => getApplication("f2"));
  assert.equal(saved.schedule, null);
  assert.match(saved.email.body, /SECRET BODY f2/);
});

test("cancel sending: the draft is kept and the status goes back", async () => {
  await setUp(ME, [record("c1", scheduled(5))]);
  const r = await phone("/phone-api/applications/c1/schedule", { method: "DELETE" });
  assert.equal(r.body.result, "cancelled");
  const saved = await as(() => getApplication("c1"));
  assert.equal(saved.schedule, null);
  assert.equal(saved.status, "Ready to Apply");
  assert.match(saved.history.at(-1).event, /cancelled from phone/);
  assert.equal((await phone("/phone-api/applications/c1/schedule", { method: "DELETE" })).body.result, "not_scheduled");
});

test("cancel can't reach another tester's application", async () => {
  await setUp(OTHER, [record("x1", scheduled(2))]);
  assert.equal((await phone("/phone-api/applications/x1/schedule", { method: "DELETE" })).status, 404);
  assert.equal((await as(() => getApplication("x1"), OTHER)).schedule.status, "scheduled", "untouched");
});

test("reconnect Gmail: a Google sign-in link", async () => {
  const r = await phone("/phone-api/gmail/link", { method: "POST" });
  assert.match(r.body.link, /^https:\/\/accounts\.google\.com\//);
});

// ------------------------------------------
// Sending: only with "Allow sending from phone"
// ------------------------------------------
test("with sending off, the link can't write, change, send or schedule a draft", async () => {
  await setUp(ME, [record("o1")]);
  const code = (await phone("/phone-api/applications/o1")).body.application.code;
  for (const [url, body] of [
    ["draft", {}], ["revise", { wish: "shorter" }], ["recipient", { email: "a@b.com" }],
    ["send", { code }], ["schedule", { code, sendAt: inHours(2) }]
  ]) {
    const r = await phone(`/phone-api/applications/o1/${url}`, { method: "POST", body });
    assert.equal(r.status, 403, url);
    assert.equal(r.body.errorCode, "PHONE_SENDING_OFF", url);
  }
  assert.equal(sent.length, 0);
});

test("with sending on: write the email, rewrite it, and fix the address", async () => {
  await allowSending();
  await setUp(ME, [record("w1", { email: null, resumeId: null })]);
  const written = await phone("/phone-api/applications/w1/draft", { method: "POST", body: {} });
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.match(written.body.application.email.body, /ORIGINAL/);
  const rewritten = await phone("/phone-api/applications/w1/revise", { method: "POST", body: { wish: "make it shorter" } });
  assert.match(rewritten.body.application.email.body, /REWRITTEN/);
  assert.equal((await phone("/phone-api/applications/w1/recipient", { method: "POST", body: { email: "not an email" } })).body.errorCode, "BAD_RECIPIENT");
  const fixed = await phone("/phone-api/applications/w1/recipient", { method: "POST", body: { email: "talent@acme.com" } });
  assert.equal(fixed.body.application.email.to, "talent@acme.com");
  assert.equal(sent.length, 0, "writing never sends");
});

test("with sending on: only the version shown can go out, and a repeat asks first", async () => {
  await allowSending();
  await setUp(ME, [record("n1")]);
  const shown = (await phone("/phone-api/applications/n1")).body.application;
  const stale = await phone("/phone-api/applications/n1/send", { method: "POST", body: { code: "000000000000" } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.errorCode, "STALE");
  assert.equal(sent.length, 0, "a changed or unknown version is never sent");

  const ok = await phone("/phone-api/applications/n1/send", { method: "POST", body: { code: shown.code } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(sent.length, 1);
  assert.equal(ok.body.application.status, "Applied");

  const again = await phone("/phone-api/applications/n1/send", { method: "POST", body: { code: ok.body.application.code } });
  assert.equal(again.body.errorCode, "DUPLICATE", "already sent: asks before sending again");
  assert.equal(sent.length, 1);
});

test("with sending on: schedule a draft for later", async () => {
  await allowSending();
  await setUp(ME, [record("t1")]);
  const { code } = (await phone("/phone-api/applications/t1")).body.application;
  const at = inHours(4);
  const r = await phone("/phone-api/applications/t1/schedule", { method: "POST", body: { code, sendAt: at } });
  assert.equal(r.body.application.schedule.status, "scheduled");
  assert.equal((await as(() => getApplication("t1"))).schedule.sendAt, at);
  assert.equal(sent.length, 0, "not sent now");
});

// ------------------------------------------
// Settings and page files
// ------------------------------------------
test("settings: make the link, switch sending, turn it off", async () => {
  const user = "s".repeat(43);
  const call = async (method, url, body) => (await realFetch(`${base}${url}`, {
    method, headers: { "X-ApplyFlow-User": user, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {})
  })).json();
  assert.equal((await call("GET", "/api/phone")).phone.connected, false);
  const made = await call("POST", "/api/phone/key");
  assert.match(made.key, /^afphone_/);
  assert.equal(made.phone.canSend, false);
  assert.equal((await call("PATCH", "/api/phone", { canSend: true })).phone.canSend, true);
  assert.equal((await call("GET", "/api/phone")).key, undefined, "the key is never shown again");
  assert.equal((await call("DELETE", "/api/phone/key")).phone.connected, false);
  assert.equal(await access.testerForPhoneKey(made.key), null);
});

test("the phone page and everything it loads exist", async () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  const html = await fs.readFile(path.join(dir, "phone.html"), "utf8");
  const refs = [...html.matchAll(/(?:href|src)="(\/[^"#?]+)/g)].map(m => m[1]);
  assert.ok(refs.includes("/phone.js") && refs.includes("/phone.css"));
  for (const ref of refs) await fs.access(path.join(dir, ref));
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, /name="referrer" content="no-referrer"/);
});
