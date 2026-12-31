// Muse connection: private keys, questions instead of errors, and safe sending.
// Fake AI (Groq), fake Gmail and a throw-away data folder. No real email or AI call.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.APPLYFLOW_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "applyflow-muse-test-"));
process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.PUBLIC_URL = "https://applyflow.example";
process.env.VERCEL = "1"; // don't start the real server on port 3000
process.env.SUPABASE_URL = ""; // set but empty, so .env can't point the tests at the real database

const { runAsUser } = await import("../lib/context.js");
const { updateJson, writeFile, readJson } = await import("../lib/store.js");
const { getApplication, modifyApplication } = await import("../lib/applications.js");
const { _setGroqFetchForTests } = await import("../lib/groq.js");
const access = await import("../lib/muse-access.js");
const { runMuseTool } = await import("../lib/muse-tools.js");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const { default: app } = await import("../server.js");
delete process.env.GEMINI_API_KEY; // server.js loads .env: never use real AI keys here
delete process.env.GROQ_API_KEY;

const ME = "m".repeat(43);
const OTHER = "z".repeat(43);
const R1 = "11111111-2222-3333-4444-555555555555";
const R2 = "22222222-2222-3333-4444-555555555555";
const as = (fn, user = ME) => runAsUser(user, fn);
const tool = (name, args, user) => as(() => runMuseTool(name, args), user);

// ---- Fake AI ----
let job, prompts, aiDown;
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
_setGroqFetchForTests(async (url, options) => {
  if (aiDown) return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
  const prompt = JSON.parse(options.body).messages.map(m => m.content).join("\n");
  prompts.push(prompt);
  let content;
  if (prompt.includes("recruitment information extraction")) {
    content = JSON.stringify(prompt.includes("\n[Applying for: ") ? { ...job, roles: [], jobTitle: /\n\[Applying for: (.+?)\]/.exec(prompt)[1] } : job);
  } else if (prompt.includes("THIS IS A REWRITE")) {
    content = `Subject: Shorter subject\n\nHi Asha,\n\nREWRITTEN ${words(25)}\n\nELIGIBILITY: none`;
  } else if (prompt.includes("FILLING IN THE SKELETON")) {
    content = `Subject: Application for Analyst\n\nHi Asha,\n\nORIGINAL ${words(60)}\n\nELIGIBILITY: none`;
  } else {
    content = JSON.stringify({ rankings: [
      { resumeId: R1, score: 80, reasons: [], missingSkills: [], relevantHighlights: [] },
      { resumeId: R2, score: 78, reasons: [], missingSkills: [], relevantHighlights: [] }
    ] });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), { status: 200 });
});

// ---- Fake Google ----
const realFetch = globalThis.fetch;
let sent, gmailSend, googleToken;
globalThis.fetch = async (url, options) => {
  const u = String(url?.url || url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, options);
  if (u.includes("gmail.googleapis.com")) return gmailSend(options);
  if (u.includes("oauth2.googleapis.com/token")) return googleToken();
  throw new Error(`unexpected fetch ${u}`);
};
const gmailOk = async (options) => {
  sent.push(String(options.body));
  return new Response(JSON.stringify({ id: `msg-${sent.length}`, threadId: "t" }), { status: 200 });
};

let n = 0;
const post = () => `Asha Rao is hiring an Analyst at Acme, opening number ${++n}. SQL and Excel needed. Send your resume to asha.rao${n}@acme.com today.`;
const start = async (extra = {}) => {
  const post_text = post();
  job.email = `asha.rao${n}@acme.com`;
  return tool("start_application", { post_text, ...extra });
};

async function setUp(user = ME) {
  await as(async () => {
    await updateJson("applications", {}, () => ({ value: { applications: [] } }));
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

let key;
beforeEach(async () => {
  prompts = []; sent = []; gmailSend = gmailOk; aiDown = false;
  googleToken = async () => new Response(JSON.stringify({ access_token: "a", expires_in: 3600 }), { status: 200 });
  job = { isHiringPost: true, jobTitle: "Analyst", company: "Acme", recruiter: "Asha Rao", email: null, experience: null, location: null, joining: null, category: "Analyst", skills: [], applicationInstructions: null, deadline: null, experienceLevel: null, employmentType: null, requirements: [], inferredFields: [], roles: [] };
  await setUp();
  key = await as(() => access.createMuseKey());
  await as(() => access.setRealSending(true));
});

// ------------------------------------------
test("keys: only a hash is stored; new, cancelled and made-up keys are handled", async () => {
  assert.equal(await access.testerForMuseKey(key), ME);
  assert.ok(!JSON.stringify(await as(() => readJson("muse", {}))).includes(key));
  const second = await as(() => access.createMuseKey());
  assert.equal(await access.testerForMuseKey(key), null, "the old key stops working");
  assert.equal(await access.testerForMuseKey(second), ME);
  assert.equal((await as(() => access.museStatus())).realSending, false, "a new key starts in practice mode");
  await as(() => access.revokeMuseKey());
  assert.equal(await access.testerForMuseKey(second), null);
  for (const bad of [undefined, "", ME, "afmuse_" + "a".repeat(43)]) assert.equal(await access.testerForMuseKey(bad), null);
});

test("post → review → approve → sent once, with the exact email that was shown", async () => {
  const r = await start();
  assert.equal(r.status, "review");
  assert.match(r.show_user, new RegExp(`To: asha\\.rao${n}@acme\\.com`));
  assert.match(r.show_user, /ORIGINAL/);
  assert.match(r.show_user, /"Business" resume fits about equally well/);
  assert.equal(sent.length, 0, "nothing is sent before approval");

  const args = { application_id: r.application_id, confirmation_code: r.confirmation_code };
  assert.equal((await tool("send_application", args)).status, "done");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /cv0\.pdf/);

  const again = await tool("send_application", args);
  assert.equal(again.status, "ask_user");
  assert.match(again.question, /already applied/);
  assert.equal((await tool("send_application", { ...args, send_again: true })).status, "review", "old approval can't be reused");
  assert.equal(sent.length, 1);
});

test("anything changed after the user looked → shown again, not sent", async () => {
  const r = await start();
  await as(() => modifyApplication(r.application_id, (a) => { a.email.body += " edited in the dashboard"; }));
  const answer = await tool("send_application", { application_id: r.application_id, confirmation_code: r.confirmation_code });
  assert.equal(answer.status, "review");
  assert.match(answer.show_user, /edited in the dashboard/);
  assert.equal(sent.length, 0);
});

test("practice mode never sends or schedules", async () => {
  await as(() => access.setRealSending(false));
  const r = await start();
  const args = { application_id: r.application_id, confirmation_code: r.confirmation_code };
  assert.equal((await tool("send_application", args)).status, "practice");
  assert.equal((await tool("schedule_application", { ...args, send_at: new Date(Date.now() + 3600e3).toISOString() })).status, "practice");
  assert.equal(sent.length, 0);
  assert.equal((await as(() => getApplication(r.application_id))).schedule ?? null, null);
});

test("no email in the post → asks, gives the form link, then continues with the user's address", async () => {
  const r = await tool("start_application", { post_text: "Acme is hiring an Analyst. Apply through the form https://lnkd.in/abc123 please." });
  assert.equal(r.status, "ask_user");
  assert.match(r.question, /no email address/);
  assert.deepEqual(r.links_in_post, ["https://lnkd.in/abc123"]);
  assert.ok(!prompts.some(p => p.includes("FILLING IN THE SKELETON")), "no email written yet");

  assert.match((await tool("set_recruiter_email", { application_id: r.application_id, email: "not an email" })).question, /doesn't look right/);
  const next = await tool("set_recruiter_email", { application_id: r.application_id, email: "hr@acme.com" });
  assert.equal(next.status, "review");
  assert.match(next.show_user, /To: hr@acme\.com/);
  assert.match(next.show_user, /not written like this in the post/);
});

test("several jobs in one post → asks which one", async () => {
  job.roles = ["Analyst", "Designer"];
  const post_text = post();
  job.email = `asha.rao${n}@acme.com`;
  const r = await tool("start_application", { post_text });
  assert.match(r.question, /2 jobs: Analyst, Designer/);
  const chosen = await tool("start_application", { post_text, role: "Designer" });
  assert.equal(chosen.status, "review");
  assert.match(chosen.show_user, /Designer at Acme/);
});

test("changes: ApplyFlow rewrites; Muse can't submit an email text", async () => {
  const r = await start();
  const revised = await tool("revise_email", { application_id: r.application_id, what_the_user_wants: "make it shorter" });
  assert.match(revised.show_user, /REWRITTEN/);
  assert.match(revised.show_user, /Me Myself/, "sign-off added by ApplyFlow");
  assert.notEqual(revised.confirmation_code, r.confirmation_code);
  const prompt = prompts.at(-1);
  assert.match(prompt, /make it shorter/);
  assert.match(prompt, /ORIGINAL/);
  const count = prompts.length;
  assert.equal((await tool("revise_email", { application_id: r.application_id, what_the_user_wants: "Dear Sir, ".repeat(80) })).status, "ask_user");
  assert.equal(prompts.length, count);
});

test("another resume → new email with that resume", async () => {
  const r = await start();
  const other = await tool("use_resume", { application_id: r.application_id, resume_id: R2 });
  assert.match(other.show_user, /Resume: Business/);
  assert.match((await tool("use_resume", { application_id: r.application_id, resume_id: "nope" })).question, /Data, Business/);
});

test("schedule: needs a time zone, blocks edits while scheduled, can be cancelled", async () => {
  const r = await start();
  const args = { application_id: r.application_id, confirmation_code: r.confirmation_code };
  assert.match((await tool("schedule_application", { ...args, send_at: "2030-01-01T09:00:00" })).question, /time zone/);
  assert.match((await tool("schedule_application", { ...args, send_at: "2020-01-01T09:00:00+05:30" })).question, /at least 1 minute/);
  const ok = await tool("schedule_application", { ...args, send_at: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(ok.status, "done");
  assert.match((await tool("revise_email", { application_id: r.application_id, what_the_user_wants: "shorter" })).question, /already scheduled/);
  assert.equal((await tool("cancel_scheduled", { application_id: r.application_id })).status, "done");
  assert.equal((await as(() => getApplication(r.application_id))).schedule, null);
  assert.equal(sent.length, 0);
});

test("Gmail expired → a question with a sign-in link, draft kept", async () => {
  const r = await start();
  await as(() => updateJson("gmail-tokens", null, (t) => ({ value: { ...t, expiry: 0 } })));
  googleToken = async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  const answer = await tool("send_application", { application_id: r.application_id, confirmation_code: r.confirmation_code });
  assert.equal(answer.status, "ask_user");
  assert.match(answer.link, /^https:\/\/accounts\.google\.com\//);
  assert.equal(sent.length, 0);
});

test("connection lost while sending → asks to check Sent, never suggests a blind retry", async () => {
  for (const failure of [new TypeError("fetch failed"), new DOMException("timed out", "TimeoutError")]) {
    const r = await start();
    gmailSend = async () => { throw failure; };
    const answer = await tool("send_application", { application_id: r.application_id, confirmation_code: r.confirmation_code });
    assert.match(answer.question, /Sent folder/);
  }
});

test("every other problem is a question, without codes or crashes", async () => {
  assert.match((await tool("start_application", { post_text: "too short" })).question, /clearer screenshot/);
  assert.match((await tool("show_application", { application_id: "missing" })).question, /can't find/);
  job.isHiringPost = false;
  assert.match((await start()).question, /doesn't look like a hiring post/);
  job.isHiringPost = true;
  aiDown = true;
  assert.match((await start()).question, /AI key/);
  aiDown = false;
  await as(() => updateJson("resumes", {}, () => ({ value: { resumes: [] } })));
  assert.match((await start()).question, /no resume ready/);
});

test("one tester's key never reaches another tester's applications", async () => {
  const r = await start();
  await setUp(OTHER);
  assert.match((await tool("show_application", { application_id: r.application_id }, OTHER)).question, /can't find/);
  assert.equal((await tool("list_applications", {}, OTHER)).applications.length, 0);
});

// ------------------------------------------
// The real endpoint, with the official MCP client
// ------------------------------------------
const http = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
const base = `http://127.0.0.1:${http.address().port}`;
after(() => http.close());

test("over HTTP: the key is required, and tester IDs don't work as keys", async () => {
  for (const headers of [{}, { Authorization: `Bearer ${ME}` }, { "X-ApplyFlow-User": ME }]) {
    const res = await realFetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
    assert.equal(res.status, 401);
  }
});

test("over HTTP: an MCP client connects, lists the tools and prepares an application", async () => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  assert.match(client.getInstructions(), /ApplyFlow writes the emails, never you/);
  const { tools } = await client.listTools();
  const send = tools.find(t => t.name === "send_application");
  assert.equal(send.annotations.destructiveHint, true);
  assert.ok(!tools.some(t => Object.keys(t.inputSchema.properties || {}).some(p => /^(body|subject|email_text)$/.test(p))), "no tool takes email text");

  const post_text = post();
  job.email = `asha.rao${n}@acme.com`;
  const result = await client.callTool({ name: "start_application", arguments: { post_text } });
  const answer = JSON.parse(result.content[0].text);
  assert.equal(answer.status, "review");
  assert.ok(await as(() => getApplication(answer.application_id)), "saved in the key owner's space");
  await client.close();
});

test("over HTTP: settings page makes, switches and cancels the key", async () => {
  const call = async (method, url, body) => (await realFetch(`${base}${url}`, {
    method, headers: { "X-ApplyFlow-User": OTHER, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {})
  })).json();
  const made = await call("POST", "/api/muse/key");
  assert.match(made.key, /^afmuse_/);
  assert.equal(made.muse.realSending, false);
  assert.equal((await call("PATCH", "/api/muse", { realSending: true })).muse.realSending, true);
  assert.equal((await call("GET", "/api/muse")).key, undefined);
  assert.equal((await call("DELETE", "/api/muse/key")).muse.connected, false);
  assert.equal(await access.testerForMuseKey(made.key), null);
});

test("CC from the post is shown, sent, and can be changed; the approval covers it", async () => {
  job.email = "jobs@acme.com";
  const r = await tool("start_application", { post_text: `${post()} Or mail jobs@acme.com and keep in CC boss@acme.com` });
  assert.match(r.show_user, /To: jobs@acme\.com\nCC: boss@acme\.com\n/);
  assert.match(r.show_user, /Hi Team Acme,/, "a shared inbox is not greeted as Asha");

  const without = await tool("set_cc", { application_id: r.application_id, cc: [] });
  assert.doesNotMatch(without.show_user, /^CC:/m);
  assert.equal((await tool("send_application", { application_id: r.application_id, confirmation_code: r.confirmation_code })).status, "review", "old approval had a CC");
  assert.equal((await tool("set_cc", { application_id: r.application_id, cc: ["oops"] })).status, "ask_user");

  const again = await tool("set_cc", { application_id: r.application_id, cc: ["boss@acme.com"] });
  const answer = await tool("send_application", { application_id: r.application_id, confirmation_code: again.confirmation_code });
  assert.match(answer.message, /jobs@acme\.com \(CC boss@acme\.com\)/);
  assert.match(sent[0], /^Cc: boss@acme\.com\r$/m);
  assert.match((await as(() => getApplication(r.application_id))).history.at(-1).event, /\(CC boss@acme\.com\)/);
});

test("changing the address stops greeting the poster by name", async () => {
  const r = await start();
  assert.match(r.show_user, /Hi Asha,/);
  const changed = await tool("set_recruiter_email", { application_id: r.application_id, email: "vaishnavi@acme.com" });
  assert.match(changed.show_user, /Hi Team Acme,/);
});

test("a scheduled email keeps its CC", async () => {
  const r = await start();
  const cc = await tool("set_cc", { application_id: r.application_id, cc: ["boss@acme.com"] });
  const s = await tool("schedule_application", { application_id: r.application_id, confirmation_code: cc.confirmation_code, send_at: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(s.status, "done");
  assert.match(s.message, /CC boss@acme\.com/);
  assert.deepEqual((await as(() => getApplication(r.application_id))).email.cc, ["boss@acme.com"]);
});

// ------------------------------------------
// Rate limit: only tool calls count, not the MCP setup messages around them
// ------------------------------------------
async function museClientFor(user) {
  await setUp(user);
  return as(() => access.createMuseKey(), user);
}
async function connect(k) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${k}` } } }));
  return client;
}

test("rate limit: reconnecting for every pair of calls (like Muse) doesn't hit the limit", async () => {
  const k = await museClientFor("q".repeat(43));
  // Muse's batch: about 9-10 emails, each "fetch the code" + "schedule". Do 25 pairs, each on a fresh connection.
  for (let i = 0; i < 25; i++) {
    const client = await connect(k);
    for (let j = 0; j < 2; j++) {
      const answer = JSON.parse((await client.callTool({ name: "list_resumes", arguments: {} })).content[0].text);
      assert.equal(answer.status, "done", `pair ${i + 1}, call ${j + 1}`);
    }
    await client.close();
  }
});

test("rate limit: the 61st tool call in a minute gets 429 with Retry-After", async () => {
  const k = await museClientFor("w".repeat(43));
  const call = (id) => realFetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_resumes", arguments: {} } })
  });
  for (let i = 1; i <= 60; i++) assert.notEqual((await call(i)).status, 429, `call ${i}`);
  const limited = await call(61);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  const body = await limited.json();
  assert.equal(body.errorCode, "LOCAL_RATE_LIMIT");
  assert.match(body.error, /retryAfterSeconds/);
});
