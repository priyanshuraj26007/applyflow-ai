// ==========================================
// APPLYFLOW AI — BACKEND (hosted on Vercel, or on your own PC)
// ==========================================
// One backend shared by all testers. Every /api request carries the tester's
// random ID (X-ApplyFlow-User header, made by the extension on install) and only
// ever touches that tester's data. Routes only — the real work lives in ./lib:
//   context.js       which tester is making this request + background work
//   ai-router.js     AI providers (Groq, Gemini), racing, fallbacks, retries
//   gemini.js/groq.js one request to one provider
//   ai.js            prompts + validation (job, resume, match, email)
//   resumes.js       PDF upload/validation/extraction + resume library
//   applications.js  application tracking + duplicate detection
//   gmail.js         OAuth 2.0 + sending with attachment
//   settings.js      sender profile + writing preferences
//   prepare.js       resume match + email draft (shared by the extension and Muse)
//   muse-access.js   the tester's private key for Muse; muse-tools.js: what Muse can do
//   phone-access.js  the private phone link; phone.js: what the phone page may do
//   account.js       "Sign in with Google": the Google account finds the tester's data
//   store.js         per-tester storage: Supabase when hosted, files on your PC
import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";

import { callAI, aiKeys, MODEL_TIERS, PROVIDER_ORDER } from "./lib/ai-router.js";
import { runAsUser, LOCAL_USER, USER_ID_RE, currentUserId, background } from "./lib/context.js";
import { USING_SUPABASE, supabaseClient } from "./lib/store.js";
import { sendApplication } from "./lib/sender.js";
import { scheduleApplication, cancelSchedule, dropSchedule, runDueJobs, startLocalScheduler, syncCronConfig } from "./lib/scheduler.js";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeJobPost, normaliseJob, DEFAULT_EMAIL_SKELETON } from "./lib/ai.js";
import { ABOUT_ME_PROMPT, aboutMeState, ensureCondensed } from "./lib/about-me.js";
import {
  listResumes, getResume, addResume, replaceResumeFile, editResume, deleteResume,
  analyseAndSave, publicResume, readResumeFile, MAX_RESUME_BYTES
} from "./lib/resumes.js";
import {
  listApplications, getApplication, upsertFromPost, editApplication,
  deleteApplication, findDuplicates, assertFresh, STATUSES
} from "./lib/applications.js";
import * as gmail from "./lib/gmail.js";
import { getSettings, saveSettings, publicSettings } from "./lib/settings.js";
import { prepareApplication } from "./lib/prepare.js";
import { accountStatus, collectHandoff, ATTEMPT_RE } from "./lib/account.js";
import { museStatus, createMuseKey, revokeMuseKey, setRealSending, testerForMuseKey, noteMuseUse } from "./lib/muse-access.js";
import { phoneStatus, createPhoneKey, revokePhoneKey, setPhoneSending, testerForPhoneKey, notePhoneUse } from "./lib/phone-access.js";
import * as phone from "./lib/phone.js";

const app = express();
const PORT = Number(process.env.PORT) || 3000;
// Hosted = running on Vercel (or any server with a public address in PUBLIC_URL).
const HOSTED = Boolean(process.env.VERCEL || process.env.PUBLIC_URL);
const PUBLIC_ORIGIN = process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).origin : null;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
// Optional: lock the API to your extension's ID (chrome://extensions → ApplyFlow AI → ID).
const EXTENSION_ID = (process.env.ALLOWED_EXTENSION_ID || "").trim();

// ------------------------------------------
// SECURITY
// ------------------------------------------
app.disable("x-powered-by");

// Cold-start visibility: each response says how long this server instance has been up,
// and whether this is the first request it ever served (= the visitor waited for a cold start).
const BOOTED_AT = Date.now();
let requestsServed = 0;
app.use((req, res, next) => {
  res.set("X-Instance-Age", String(Math.round((Date.now() - BOOTED_AT) / 1000)));
  if (requestsServed++ === 0) res.set("X-Cold-Start", "1");
  next();
});

// 1. On your PC: block DNS-rebinding attacks — only answer requests addressed to this machine.
app.use((req, res, next) => {
  if (!HOSTED && !ALLOWED_HOSTS.has(req.headers.host)) {
    return res.status(403).json({ success: false, errorCode: "BAD_HOST", error: "Forbidden host." });
  }
  next();
});

// 2. Only the ApplyFlow extension (and this server's own pages) may call the API.
//    Without this, any website you visit could use your Gemini quota or read your data.
function isAllowedOrigin(origin) {
  if (!origin) return true; // PowerShell/curl tests and normal page navigations
  if (origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`) return true;
  if (PUBLIC_ORIGIN && origin === PUBLIC_ORIGIN) return true;
  if (origin.startsWith("chrome-extension://")) {
    return !EXTENSION_ID || origin === `chrome-extension://${EXTENSION_ID}`;
  }
  return false;
}
app.use((req, res, next) => {
  if (!isAllowedOrigin(req.headers.origin)) {
    console.warn(`ApplyFlow AI: blocked request from origin ${req.headers.origin}`);
    return res.status(403).json({ success: false, errorCode: "FORBIDDEN_ORIGIN", error: "Origin not allowed." });
  }
  next();
});
app.use(cors({ origin: (origin, cb) => cb(null, isAllowedOrigin(origin)) }));
app.use(express.json({ limit: "200kb" }));

// Hosted: once per server start, give the database the address + secret its
// once-a-minute scheduler uses to call /internal/send-due (see lib/scheduler.js).
let cronConfigSynced = false;
app.use((req, res, next) => {
  if (!cronConfigSynced && USING_SUPABASE) {
    cronConfigSynced = true;
    background(syncCronConfig().catch((e) => { cronConfigSynced = false; throw e; }));
  }
  next();
});

// 3. Which tester is this? Every /api request runs inside that tester's own data space.
//    On your PC the header is optional (curl tests use the "local" space).
app.use("/api", (req, res, next) => {
  const id = req.headers["x-applyflow-user"];
  if (id === undefined && !HOSTED) return runAsUser(LOCAL_USER, next);
  if (typeof id !== "string" || !USER_ID_RE.test(id)) {
    return res.status(401).json({
      success: false, errorCode: "NO_USER_ID",
      error: "This copy of ApplyFlow has no tester ID. Reload the extension in chrome://extensions."
    });
  }
  runAsUser(id, next);
});

// 4. Simple in-memory rate limiting (per tester) for endpoints that spend AI quota.
// cost(req) says how many hits a request counts as (0 = free); message is the 429 text.
function rateLimit(max, windowMs, { cost = () => 1, message = "Too many AI requests. Please wait a minute." } = {}) {
  const hitsByUser = new Map();
  return (req, res, next) => {
    const n = cost(req);
    if (n <= 0) return next();
    const now = Date.now();
    const user = currentUserId();
    const hits = (hitsByUser.get(user) || []).filter(t => now - t < windowMs);
    if (hits.length + n > max) {
      const wait = Math.max(1, Math.ceil(((hits[0] ?? now) + windowMs - now) / 1000));
      return res.status(429).set("Retry-After", String(wait))
        .json({ success: false, errorCode: "LOCAL_RATE_LIMIT", error: message, retryAfterSeconds: wait });
    }
    for (let i = 0; i < n; i++) hits.push(now);
    hitsByUser.set(user, hits);
    if (hitsByUser.size > 5000) hitsByUser.clear();
    next();
  };
}
const aiLimiter = rateLimit(40, 60_000);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_RESUME_BYTES, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => {
    const ok = file.mimetype === "application/pdf" ||
      (file.mimetype === "application/octet-stream" && /\.pdf$/i.test(file.originalname));
    cb(ok ? null : Object.assign(new Error("Only PDF files are allowed."), { status: 400, code: "INVALID_FILE" }), ok);
  }
});
const singlePdf = (req, res, next) => upload.single("file")(req, res, (err) => {
  if (err?.code === "LIMIT_FILE_SIZE") return next(Object.assign(new Error(`Resume must be ${MAX_RESUME_BYTES / 1024 / 1024} MB or smaller.`), { status: 413, code: "FILE_TOO_LARGE" }));
  next(err);
});

// Wrap async route handlers so errors reach the error handler.
const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const isNonEmptyString = (v, min = 1) => typeof v === "string" && v.trim().length >= min;

// ------------------------------------------
// HEALTH + STATUS
// ------------------------------------------
// The product website + extension download (public/). On Vercel these files are served
// straight from Vercel's CDN; on your PC this line serves them.
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "public"), { maxAge: "10m" }));

const health = (req, res) => res.json({ success: true, message: "ApplyFlow AI backend is running!" });
app.get("/", health);         // only reached if public/index.html is missing
app.get("/health", health);

app.get("/api/status", route(async (req, res) => {
  const [resumes, applications, gmailStatus, keys] = await Promise.all([listResumes(), listApplications(), gmail.getStatus(), aiKeys()]);
  res.json({
    success: true,
    models: MODEL_TIERS,
    aiKeys: { groq: Boolean(keys.groq), gemini: Boolean(keys.gemini) },
    resumes: resumes.length,
    analysedResumes: resumes.filter(r => r.profile).length,
    applications: applications.length,
    applied: applications.filter(a => a.appliedAt).length,
    scheduled: applications.filter(a => a.schedule?.status === "scheduled").length,
    scheduleFailed: applications.filter(a => a.schedule?.status === "failed").length,
    gmail: gmailStatus
  });
}));

// ?provider=groq|gemini tests just that key (used right after a key is saved).
app.get("/api/test-gemini", aiLimiter, route(async (req, res) => {
  const only = ["groq", "gemini"].includes(req.query.provider) ? req.query.provider : undefined;
  console.log(`ApplyFlow AI: Sending test request to the AI${only ? ` (${only})` : ""}...`);
  const result = await callAI("fast", "Reply with exactly: ApplyFlow AI connected successfully!", {}, { only });
  res.json({
    success: true,
    message: result.text,
    model: result.model,
    responseTime: `${(result.durationMs / 1000).toFixed(2)} seconds`
  });
}));

// ------------------------------------------
// JOB POST ANALYSIS
// ------------------------------------------
app.post("/api/analyze-job", aiLimiter, route(async (req, res) => {
  const { postText, sourceUrl } = req.body || {};

  if (!postText || typeof postText !== "string") {
    return res.status(400).json({ success: false, error: "Please provide valid LinkedIn post text." });
  }
  if (postText.trim().length < 30) {
    return res.status(400).json({ success: false, error: "The LinkedIn post is too short to analyse." });
  }

  console.log("ApplyFlow AI: Analysing LinkedIn job post...");
  const text = postText.slice(0, 10000);
  const { job, model } = await analyzeJobPost(text);

  let applicationId = null;
  let duplicates = [];
  if (job.isHiringPost) {
    const record = await upsertFromPost({
      postText: text, sourceUrl: safeUrl(sourceUrl), job, analysedWith: model, analysisSource: "gemini"
    });
    applicationId = record.id;
    duplicates = (await findDuplicates(record)).filter(d => d.appliedAt);
  }

  console.log(`ApplyFlow AI: Job analysis completed (${model}).`);
  res.json({ success: true, model, job, applicationId, alreadyApplied: duplicates.length > 0 || undefined });
}));

function safeUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(^|\.)linkedin\.com$/.test(url.hostname) ? url.href.slice(0, 500) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------
// APPLICATIONS
// ------------------------------------------
app.get("/api/applications", route(async (req, res) => {
  const apps = await listApplications();
  res.json({
    success: true,
    statuses: STATUSES,
    applications: apps.map(({ postText, history, ...rest }) => rest)
  });
}));

// Create a record from locally-extracted data (used when Gemini was unavailable).
app.post("/api/applications", route(async (req, res) => {
  const { postText, sourceUrl, job } = req.body || {};
  if (!isNonEmptyString(postText, 30)) {
    return res.status(400).json({ success: false, error: "Post text is required." });
  }
  const record = await upsertFromPost({
    postText: postText.slice(0, 10000),
    sourceUrl: safeUrl(sourceUrl),
    job: job ? normaliseJob({ ...job, isHiringPost: true }) : null,
    analysisSource: "local"
  });
  res.json({ success: true, application: record });
}));

app.get("/api/applications/:id", route(async (req, res) => {
  const record = await getApplication(req.params.id);
  if (!record) return res.status(404).json({ success: false, error: "Application not found." });
  res.json({ success: true, application: record, duplicates: await findDuplicates(record), statuses: STATUSES });
}));

app.patch("/api/applications/:id", route(async (req, res) => {
  let record = await editApplication(req.params.id, req.body || {});
  // Status changed by hand away from "Scheduled" → the scheduled send is called off.
  if (record.schedule && req.body?.status && req.body.status !== "Scheduled") record = (await dropSchedule(record.id)) || record;
  res.json({ success: true, application: record });
}));

app.delete("/api/applications/:id", route(async (req, res) => {
  res.json({ success: true, ...(await deleteApplication(req.params.id)) });
}));

// Match resumes + draft the email. Body: { resumeId?, rematch?, regenerateEmail? }
app.post("/api/applications/:id/prepare", aiLimiter, route(async (req, res) => {
  const record = await prepareApplication(req.params.id, req.body || {});
  res.json({ success: true, application: record, duplicates: await findDuplicates(record) });
}));

// Send — ONLY ever triggered by the user clicking "Send Application".
app.post("/api/applications/:id/send", route(async (req, res) => {
  const { to, cc, subject, body, resumeId, confirm, allowDuplicate } = req.body || {};
  if (confirm !== true) {
    return res.status(400).json({ success: false, errorCode: "NOT_CONFIRMED", error: "Sending requires explicit confirmation." });
  }
  const before = await getApplication(req.params.id);
  assertFresh(before, req.body?.baseUpdatedAt); // never send what an out-of-date page shows
  const updated = await sendApplication({ id: req.params.id, to, cc, subject, body, resumeId, allowDuplicate });
  if (before?.schedule) await dropSchedule(req.params.id); // "Send now" on a scheduled email
  res.json({ success: true, application: updated });
}));

// Send later — also only after the user confirms. Body: send fields + sendAt (ISO time).
app.post("/api/applications/:id/schedule", route(async (req, res) => {
  const { to, cc, subject, body, resumeId, sendAt, confirm, allowDuplicate } = req.body || {};
  if (confirm !== true) {
    return res.status(400).json({ success: false, errorCode: "NOT_CONFIRMED", error: "Scheduling requires explicit confirmation." });
  }
  assertFresh(await getApplication(req.params.id), req.body?.baseUpdatedAt);
  const result = await scheduleApplication({ id: req.params.id, to, cc, subject, body, resumeId, sendAt, allowDuplicate });
  res.json({ success: true, ...result });
}));

app.delete("/api/applications/:id/schedule", route(async (req, res) => {
  res.json({ success: true, application: await cancelSchedule(req.params.id) });
}));

// Calls from Supabase's pg_cron carry the shared secret (Vercel env CRON_SECRET).
function fromCron(req) {
  const secret = process.env.CRON_SECRET || "";
  const given = String(req.headers["x-cron-secret"] || "");
  return secret.length >= 32 && given.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

// Called every minute by Supabase (pg_cron) — but only when a scheduled email is due.
// Not under /api (no tester ID: it sends for every tester).
app.post("/internal/send-due", route(async (req, res) => {
  if (!fromCron(req)) return res.status(401).json({ success: false, errorCode: "FORBIDDEN", error: "Not allowed." });
  res.json({ success: true, ...(await runDueJobs()) });
}));

// Called every 3 minutes by Supabase so the server never goes cold (see the keep-warm
// migration). One tiny database read also keeps the free Supabase project active.
app.post("/internal/warm", route(async (req, res) => {
  if (!fromCron(req)) return res.status(401).json({ success: false, errorCode: "FORBIDDEN", error: "Not allowed." });
  // Record the ping (proves the keep-warm job runs, and counts as database activity).
  if (USING_SUPABASE) {
    await (await supabaseClient()).from("applyflow_config")
      .upsert({ key: "last_warm_ping", value: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "key" });
  }
  res.json({ success: true, warm: true, instanceAgeSeconds: Math.round((Date.now() - BOOTED_AT) / 1000) });
}));

// ------------------------------------------
// RESUME LIBRARY
// ------------------------------------------
app.get("/api/resumes", route(async (req, res) => {
  res.json({ success: true, resumes: (await listResumes()).map(publicResume) });
}));

app.post("/api/resumes", singlePdf, route(async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, errorCode: "NO_FILE", error: "Please choose a PDF file." });
  const resume = await addResume({
    buffer: req.file.buffer,
    originalName: req.file.originalname,
    label: req.body?.label,
    category: req.body?.category
  });
  background(analyseAndSave(resume.id)); // runs after the response; dashboard polls
  res.status(201).json({ success: true, resume });
}));

app.put("/api/resumes/:id/file", singlePdf, route(async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, errorCode: "NO_FILE", error: "Please choose a PDF file." });
  const resume = await replaceResumeFile(req.params.id, { buffer: req.file.buffer, originalName: req.file.originalname });
  background(analyseAndSave(resume.id));
  res.json({ success: true, resume });
}));

app.patch("/api/resumes/:id", route(async (req, res) => {
  const { label, category, isDefault } = req.body || {};
  res.json({ success: true, resume: await editResume(req.params.id, { label, category, isDefault }) });
}));

app.post("/api/resumes/:id/analyze", aiLimiter, route(async (req, res) => {
  res.json({ success: true, resume: await analyseAndSave(req.params.id) });
}));

app.delete("/api/resumes/:id", route(async (req, res) => {
  res.json({ success: true, ...(await deleteResume(req.params.id)) });
}));

app.get("/api/resumes/:id/file", route(async (req, res) => {
  const resume = await getResume(req.params.id);
  if (!resume) return res.status(404).json({ success: false, error: "Resume not found." });
  const content = await readResumeFile(resume);
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${(resume.originalName || "resume.pdf").replace(/"/g, "")}"`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store"
  });
  res.send(content);
}));

// ------------------------------------------
// SETTINGS
// ------------------------------------------
app.get("/api/settings", route(async (req, res) => {
  const settings = await getSettings();
  res.json({
    success: true, settings: publicSettings(settings),
    aboutMe: await ensureCondensed(settings), // also resumes a condense that stopped or failed earlier
    aboutMePrompt: ABOUT_ME_PROMPT,
    defaultSkeleton: DEFAULT_EMAIL_SKELETON
  });
}));
app.put("/api/settings", route(async (req, res) => {
  const settings = await saveSettings(req.body || {});
  const aboutMeSaved = typeof req.body?.aboutMe === "string";
  res.json({ success: true, settings: publicSettings(settings), aboutMe: await ensureCondensed(settings, { fresh: aboutMeSaved }) });
}));

// ------------------------------------------
// GMAIL OAUTH
// ------------------------------------------
app.get("/api/gmail/status", route(async (req, res) => {
  res.json({ success: true, ...(await gmail.getStatus()) });
}));

// The extension asks for a sign-in link (with its tester ID in the header), then opens it.
// ------------------------------------------
// ACCOUNT: "Sign in with Google" (lib/account.js)
// ------------------------------------------
app.get("/api/account", route(async (req, res) => {
  res.json({ success: true, account: await accountStatus() });
}));
// Start: the install makes a random attempt ID and keeps it to itself.
app.post("/api/account/signin", route(async (req, res) => {
  const attempt = req.body?.attempt;
  if (!ATTEMPT_RE.test(attempt || "")) return res.status(400).json({ success: false, errorCode: "BAD_ATTEMPT", error: "Please start the sign-in again." });
  res.set("Cache-Control", "no-store").json({ success: true, url: await gmail.buildAuthUrl({ attempt }) });
}));
// Finish: the same install collects which account it signed in to (once).
app.post("/api/account/signin/result", route(async (req, res) => {
  const result = await collectHandoff(req.body?.attempt);
  res.set("Cache-Control", "no-store").json({ success: true, done: Boolean(result), ...(result || {}) });
}));

app.post("/api/gmail/connect", route(async (req, res) => {
  res.json({ success: true, url: await gmail.buildAuthUrl() });
}));

app.get("/auth/google/callback", async (req, res) => {
  try {
    const { email } = await gmail.handleCallback(req.query);
    res.type("html").send(resultPage(true, `Signed in${email ? ` as ${email}` : ""}, and Gmail is connected. You can close this tab and return to ApplyFlow.`));
  } catch (error) {
    console.error(`ApplyFlow AI: Gmail connect failed [${error.code}]: ${error.message}`);
    res.status(error.status || 500).type("html").send(resultPage(false, error.message));
  }
});

app.post("/api/gmail/disconnect", route(async (req, res) => {
  await gmail.disconnect();
  res.json({ success: true });
}));

// ------------------------------------------
// MUSE (Meta's agent, used from WhatsApp)
// ------------------------------------------
// Settings page: make / cancel the key and switch real sending on or off.
app.get("/api/muse", route(async (req, res) => {
  res.json({ success: true, muse: await museStatus() });
}));
app.post("/api/muse/key", route(async (req, res) => {
  const key = await createMuseKey(); // shown once, never stored
  res.set("Cache-Control", "no-store").json({ success: true, key, muse: await museStatus() });
}));
app.patch("/api/muse", route(async (req, res) => {
  res.json({ success: true, muse: await setRealSending(req.body?.realSending) });
}));
app.delete("/api/muse/key", route(async (req, res) => {
  await revokeMuseKey();
  res.json({ success: true, muse: await museStatus() });
}));

// ------------------------------------------
// PHONE (public/phone.html: lib/phone.js says what it may do)
// ------------------------------------------
// Settings page: make / cancel the phone link, and switch sending from the phone on or off.
app.get("/api/phone", route(async (req, res) => {
  res.json({ success: true, phone: await phoneStatus() });
}));
app.post("/api/phone/key", route(async (req, res) => {
  const key = await createPhoneKey(); // shown once, inside the link, never stored
  res.set("Cache-Control", "no-store").json({ success: true, key, phone: await phoneStatus() });
}));
app.patch("/api/phone", route(async (req, res) => {
  res.json({ success: true, phone: await setPhoneSending(req.body?.canSend) });
}));
app.delete("/api/phone/key", route(async (req, res) => {
  await revokePhoneKey();
  res.json({ success: true, phone: await phoneStatus() });
}));

// The phone page itself: "Authorization: Bearer afphone_…". Not under /api (no tester ID).
const phoneLimiter = rateLimit(60, 60_000, { message: "Too many requests. Please wait a minute." });
const phoneAuth = route(async (req, res, next) => {
  const key = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "")?.[1];
  const tester = await testerForPhoneKey(key);
  if (!tester) {
    return res.status(401).json({
      success: false, errorCode: "BAD_PHONE_LINK",
      error: "This phone link no longer works. Make a new one in ApplyFlow → Settings → Your phone."
    });
  }
  res.set("Cache-Control", "no-store");
  return runAsUser(tester, () => phoneLimiter(req, res, () => {
    background(notePhoneUse());
    next();
  }));
});
// Every action answers with the application as it is now, so the page never shows old data.
const phoneAction = (fn) => route(async (req, res) => {
  const extra = (await fn(req)) || {};
  res.json({ success: true, ...extra, ...(await phone.phoneDetail(req.params.id)) });
});

app.get("/phone-api/applications", phoneAuth, route(async (req, res) => {
  res.json({ success: true, ...(await phone.phoneList()) });
}));
app.get("/phone-api/applications/:id", phoneAuth, route(async (req, res) => {
  res.json({ success: true, ...(await phone.phoneDetail(req.params.id)) });
}));
app.patch("/phone-api/applications/:id/status", phoneAuth, phoneAction(async (req) => {
  await phone.phoneSetStatus(req.params.id, req.body?.status);
}));
app.post("/phone-api/applications/:id/reschedule", phoneAuth, phoneAction(async (req) => {
  const { warning } = await phone.phoneReschedule(req.params.id, req.body?.sendAt, req.body?.sendAgain === true);
  return { warning };
}));
app.delete("/phone-api/applications/:id/schedule", phoneAuth, route(async (req, res) => {
  const before = await getApplication(req.params.id);
  if (!before) return res.status(404).json({ success: false, errorCode: "NOT_FOUND", error: "This application no longer exists." });
  let result = "not_scheduled";
  if (before.schedule) {
    const after = await cancelSchedule(before.id, { reason: "schedule cancelled from phone" });
    // The cron may have sent it a moment ago: say so instead of "cancelled".
    result = after?.sentMessageId && after.sentMessageId !== before.sentMessageId ? "already_sent" : "cancelled";
  }
  res.json({ success: true, result, ...(await phone.phoneDetail(before.id)) });
}));
app.post("/phone-api/gmail/link", phoneAuth, route(async (req, res) => {
  res.json({ success: true, link: await phone.phoneGmailLink() });
}));
// Needs "Allow sending from phone" (checked in lib/phone.js).
app.post("/phone-api/applications/:id/draft", phoneAuth, aiLimiter, phoneAction(async (req) => {
  await phone.phoneWriteDraft(req.params.id, typeof req.body?.resumeId === "string" ? req.body.resumeId : null);
}));
app.post("/phone-api/applications/:id/revise", phoneAuth, aiLimiter, phoneAction(async (req) => {
  await phone.phoneRevise(req.params.id, req.body?.wish);
}));
app.post("/phone-api/applications/:id/recipient", phoneAuth, phoneAction(async (req) => {
  await phone.phoneSetRecipient(req.params.id, req.body?.email);
}));
app.post("/phone-api/applications/:id/send", phoneAuth, phoneAction(async (req) => {
  await phone.phoneSend(req.params.id, req.body?.code, req.body?.sendAgain === true);
}));
app.post("/phone-api/applications/:id/schedule", phoneAuth, phoneAction(async (req) => {
  const { warning } = await phone.phoneScheduleDraft(req.params.id, req.body?.code, req.body?.sendAt, req.body?.sendAgain === true);
  return { warning };
}));

// Muse itself: an MCP server (Streamable HTTP), "Authorization: Bearer <key>".
// Loaded on first use, so the MCP library never slows the extension's cold start.
let museHandler = null;
// Only tool calls count. A stateless MCP client sends setup messages (initialize,
// tools/list, notifications) around every call, which used to use up the limit after
// about nine "show + schedule" pairs. Everything else gets a loose cap against floods.
const museToolCalls = (body) =>
  (Array.isArray(body) ? body : [body]).filter(m => m?.method === "tools/call").length;
const museToolLimiter = rateLimit(60, 60_000, {
  cost: (req) => museToolCalls(req.body),
  message: "Too many ApplyFlow actions in one minute. Wait for retryAfterSeconds, then continue where you stopped."
});
const museFloodLimiter = rateLimit(600, 60_000, { message: "Too many requests. Please wait a minute." });
app.all("/mcp", route(async (req, res, next) => {
  const key = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "")?.[1];
  const tester = await testerForMuseKey(key);
  if (!tester) {
    return res.status(401).set("WWW-Authenticate", "Bearer").json({
      success: false, errorCode: "BAD_MUSE_KEY",
      error: "This ApplyFlow key is missing, wrong or cancelled. Make a new one in ApplyFlow → Settings → Muse."
    });
  }
  museHandler ||= import("./lib/muse-tools.js").then(m => m.museNodeHandler());
  const handle = await museHandler.catch((error) => { museHandler = null; throw error; });
  return runAsUser(tester, () => museFloodLimiter(req, res, () => museToolLimiter(req, res, () => {
    background(noteMuseUse());
    return Promise.resolve(handle(req, res, req.body)).catch(next);
  })));
}));

function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function resultPage(ok, message) {
  return `<!doctype html><meta charset="utf-8"><title>ApplyFlow AI</title>
<body style="font-family:system-ui,Arial;display:grid;place-items:center;min-height:90vh;background:#f6f7f9;margin:0">
<div style="background:#fff;padding:32px 36px;border-radius:14px;box-shadow:0 6px 30px rgba(0,0,0,.08);max-width:440px;text-align:center">
<div style="font-size:40px">${ok ? "✅" : "⚠️"}</div>
<h2 style="margin:8px 0;color:${ok ? "#166534" : "#9a3412"}">${ok ? "Connected" : "Gmail connection failed"}</h2>
<p style="color:#374151;line-height:1.5">${escapeHtml(message)}</p></div></body>`;
}

// ------------------------------------------
// ERRORS
// ------------------------------------------
app.use((req, res) => {
  res.status(404).json({ success: false, errorCode: "NOT_FOUND", error: "Endpoint not found." });
});

app.use((error, req, res, next) => {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, errorCode: "BAD_JSON", error: "Request body is not valid JSON." });
  }
  const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
  const code = error?.code && typeof error.code === "string" ? error.code : "SERVER_ERROR";
  // Known errors carry safe, user-friendly messages. Unknown ones are logged, not leaked.
  const known = status < 500 || code.startsWith("GEMINI") || code.startsWith("GMAIL") || code.startsWith("STORAGE") || code === "NO_ANALYSED_RESUMES";
  console.error(`ApplyFlow AI error [${code}] ${req.method} ${req.path}: ${error?.message}`);
  if (!known) console.error(error);
  res.status(status === 500 && code.startsWith("GEMINI") ? 502 : status).json({
    success: false,
    errorCode: code,
    error: known ? error.message : "Something went wrong on the ApplyFlow AI backend.",
    ...(Array.isArray(error?.duplicates) ? { duplicates: error.duplicates } : {})
  });
});

// ------------------------------------------
// START
// ------------------------------------------
// On Vercel there is no server to start: Vercel imports `app` and runs it per request.
export default app;

if (!process.env.VERCEL) startLocalServer();

function startLocalServer() {
const server = app.listen(PORT, "127.0.0.1", () => {
  console.log(`ApplyFlow AI backend running at http://127.0.0.1:${PORT}`);
  console.log(`Storage: ${USING_SUPABASE ? "Supabase" : "files in backend/data/users"}`);
  // Hosted, Supabase's pg_cron does this; on your PC a timer checks for due emails.
  if (!USING_SUPABASE) startLocalScheduler();
  console.log(`AI providers: ${PROVIDER_ORDER.join(" → ")}`);
  console.log(`  draft: ${MODEL_TIERS.draft.join(" → ")}`);
  console.log(`  fast:  ${MODEL_TIERS.fast.join(" → ")}`);
  console.log(`  smart: ${MODEL_TIERS.smart.join(" → ")}`);
  if (!gmail.isConfigured()) console.log("Gmail: not configured yet (add GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET to .env).");
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - ApplyFlow AI may already be running. Stop the other process first.`);
  } else {
    console.error("SERVER ERROR:", error);
  }
  process.exit(1);
});

console.log("ApplyFlow AI: Starting server...");
}
