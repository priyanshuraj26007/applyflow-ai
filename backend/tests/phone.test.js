// Phone link: private key, read-only list, and "cancel sending". Throw-away data folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.APPLYFLOW_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "applyflow-phone-test-"));
process.env.PUBLIC_URL = "https://applyflow.example";
process.env.VERCEL = "1"; // don't start the real server on port 3000
process.env.SUPABASE_URL = ""; // never the real database

const { runAsUser } = await import("../lib/context.js");
const { updateJson, readJson } = await import("../lib/store.js");
const { getApplication } = await import("../lib/applications.js");
const access = await import("../lib/phone-access.js");
const { default: app } = await import("../server.js");

const ME = "p".repeat(43);
const OTHER = "o".repeat(43);
const as = (fn, user = ME) => runAsUser(user, fn);
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();

const record = (id, extra = {}) => ({
  id, job: { jobTitle: `Analyst ${id}`, company: "Acme", email: "hr@acme.com" },
  status: "Ready to Apply", postText: "SECRET POST TEXT", email: { to: "hr@acme.com", subject: `Application ${id}`, body: "SECRET BODY" },
  history: [], detectedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra
});

async function seed(user, applications) {
  await as(() => updateJson("applications", {}, () => ({ value: { applications } })), user);
}

let http, base, key;
before(async () => {
  http = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${http.address().port}`;
  key = await as(() => access.createPhoneKey());
});
after(() => http.close());

const phone = (url, { k = key, method = "GET" } = {}) =>
  fetch(`${base}${url}`, { method, headers: k ? { Authorization: `Bearer ${k}` } : {} });

test("the key: only a hash is stored, and wrong keys or tester IDs don't open anything", async () => {
  assert.match(key, /^afphone_[A-Za-z0-9_-]{43}$/);
  assert.equal(await access.testerForPhoneKey(key), ME);
  assert.ok(!JSON.stringify(await as(() => readJson("phone", {}))).includes(key));
  await seed(ME, []);
  for (const k of [null, ME, `afphone_${"x".repeat(43)}`, "afmuse_" + "y".repeat(43)]) {
    const res = await phone("/phone-api/applications", { k });
    assert.equal(res.status, 401, `key ${k}`);
    assert.equal((await res.json()).errorCode, "BAD_PHONE_LINK");
  }
  assert.equal((await phone("/phone-api/applications")).status, 200);
});

test("a new link replaces the old one, and turning it off stops it", async () => {
  const user = "n".repeat(43);
  const first = await as(() => access.createPhoneKey(), user);
  const second = await as(() => access.createPhoneKey(), user);
  assert.equal(await access.testerForPhoneKey(first), null, "the old link stops working");
  assert.equal(await access.testerForPhoneKey(second), user);
  await as(() => access.revokePhoneKey(), user);
  assert.equal(await access.testerForPhoneKey(second), null);
});

test("the list shows status and schedule, but never the post or the email text", async () => {
  await seed(ME, [
    record("a1", { status: "Scheduled", statusBeforeSchedule: "Ready to Apply", schedule: { jobId: "j1", sendAt: inHours(3), status: "scheduled", error: null } }),
    record("a2", { status: "Applied", appliedAt: new Date().toISOString(), sentMessageId: "m1" }),
    record("a3", { schedule: { jobId: "j3", sendAt: inHours(-1), status: "failed", error: "Gmail needs reconnecting" } })
  ]);
  await seed(OTHER, [record("b1")]);
  const res = await phone("/phone-api/applications");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const { applications } = await res.json();
  assert.deepEqual(applications.map(a => a.id).sort(), ["a1", "a2", "a3"], "only the link owner's applications");
  const text = JSON.stringify(applications);
  assert.ok(!text.includes("SECRET"), "no post text or email body");
  const a1 = applications.find(a => a.id === "a1");
  assert.equal(a1.schedule.status, "scheduled");
  assert.equal(a1.subject, "Application a1");
  assert.equal(applications.find(a => a.id === "a3").schedule.error, "Gmail needs reconnecting");
});

test("cancel sending: the draft is kept and the status goes back", async () => {
  await seed(ME, [record("c1", { status: "Scheduled", statusBeforeSchedule: "Ready to Apply", schedule: { jobId: "j9", sendAt: inHours(5), status: "scheduled", error: null } })]);
  const res = await phone("/phone-api/applications/c1/schedule", { method: "DELETE" });
  const body = await res.json();
  assert.equal(body.result, "cancelled");
  assert.equal(body.application.schedule, null);
  const saved = await as(() => getApplication("c1"));
  assert.equal(saved.schedule, null);
  assert.equal(saved.status, "Ready to Apply");
  assert.equal(saved.email.body, "SECRET BODY", "the draft is kept");
  assert.match(saved.history.at(-1).event, /cancelled from phone/);

  const again = await (await phone("/phone-api/applications/c1/schedule", { method: "DELETE" })).json();
  assert.equal(again.result, "not_scheduled");
});

test("cancel sending can't reach another tester's application", async () => {
  await seed(OTHER, [record("d1", { status: "Scheduled", schedule: { jobId: "j5", sendAt: inHours(2), status: "scheduled", error: null } })]);
  const res = await phone("/phone-api/applications/d1/schedule", { method: "DELETE" });
  assert.equal(res.status, 404);
  assert.equal((await as(() => getApplication("d1"), OTHER)).schedule.status, "scheduled", "untouched");
});

test("the link can't send, schedule or edit: only the two phone routes exist", async () => {
  for (const [method, url] of [["POST", "/phone-api/applications/c1/send"], ["POST", "/phone-api/applications/c1/schedule"], ["PATCH", "/phone-api/applications/c1"]]) {
    assert.equal((await phone(url, { method })).status, 404, `${method} ${url}`);
  }
  // and the phone key doesn't work on the extension's API
  const res = await fetch(`${base}/api/applications`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(res.status, 401);
});

test("settings: make, show and turn off the link", async () => {
  const user = "s".repeat(43);
  const call = async (method, url) => (await fetch(`${base}${url}`, { method, headers: { "X-ApplyFlow-User": user } })).json();
  assert.equal((await call("GET", "/api/phone")).phone.connected, false);
  const made = await call("POST", "/api/phone/key");
  assert.match(made.key, /^afphone_/);
  assert.equal(made.phone.connected, true);
  assert.equal((await call("GET", "/api/phone")).key, undefined, "the key is never shown again");
  assert.equal((await call("DELETE", "/api/phone/key")).phone.connected, false);
  assert.equal(await access.testerForPhoneKey(made.key), null);
});

test("the phone page and everything it loads exist", async () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  const html = await fs.readFile(path.join(dir, "phone.html"), "utf8");
  const refs = [...html.matchAll(/(?:href|src)="(\/[^"#]+)"/g)].map(m => m[1]);
  assert.ok(refs.includes("/phone.js") && refs.includes("/phone.css"));
  for (const ref of refs) await fs.access(path.join(dir, ref));
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, /name="referrer" content="no-referrer"/);
});
