// ==========================================
// PHONE — what the phone page shows and may do (the link itself: phone-access.js)
// ==========================================
// Always allowed:  list, open one application, change its status, move or cancel a
//                  scheduled email (already approved), reconnect Gmail.
// Needs canSend:   write / rewrite a draft, set the recipient, send now, schedule a draft.
// Sending uses the same approval code as Muse: only the version the phone just showed
// can go out. If anything changed since, the phone gets the new version to check instead.
import {
  listApplications, getApplication, editApplication, roleKey, STATUSES, ApplicationError
} from "./applications.js";
import { listResumes } from "./resumes.js";
import { scheduleApplication } from "./scheduler.js";
import { sendApplication, SendError } from "./sender.js";
import { prepareApplication, reviseApplicationEmail } from "./prepare.js";
import { fixGreeting } from "./recipients.js";
import { ccOf, confirmationCode } from "./approval.js";
import { phoneStatus } from "./phone-access.js";
import * as gmail from "./gmail.js";

/** Statuses the phone can set by hand ("Scheduled" comes only from scheduling). */
export const PHONE_STATUSES = STATUSES.filter(s => s !== "Scheduled");

const problem = (code, message, status = 400, extra = {}) => Object.assign(new ApplicationError(code, message, status), extra);

/** For each application: when an earlier application to the same opening was sent, if any. */
function appliedElsewhere(apps) {
  const sentBy = new Map();
  const add = (k, a) => { if (k) sentBy.set(k, [...(sentBy.get(k) || []), a]); };
  for (const a of apps) if (a.appliedAt) { add(`p:${a.postHash}`, a); add(`r:${roleKey(a.job)}`, a); }
  return (a) => {
    const others = [...(sentBy.get(`p:${a.postHash}`) || []), ...(sentBy.get(`r:${roleKey(a.job)}`) || [])].filter(o => o.id !== a.id);
    return others.length ? others.map(o => o.appliedAt).sort()[0] : null;
  };
}

/** One row of the list: enough to know what happened. No post, no email text. */
function rowView(a, resumes, elsewhere) {
  return {
    id: a.id,
    job: a.job?.jobTitle || "Untitled role",
    company: a.job?.company || null,
    status: a.status,
    to: a.email?.to || a.job?.email || null,
    subject: a.email?.subject || null,
    hasDraft: Boolean(a.email?.body),
    resume: resumes.get(a.resumeId) || null,
    foundAt: a.detectedAt || null,
    appliedAt: a.appliedAt || null,
    alreadyAppliedAt: a.appliedAt ? null : elsewhere(a),
    updatedAt: a.updatedAt || null,
    schedule: a.schedule
      ? { sendAt: a.schedule.sendAt, status: a.schedule.status, error: a.schedule.status === "failed" ? a.schedule.error || null : null }
      : null
  };
}

const resumeLabels = async () => new Map((await listResumes()).map(r => [r.id, r.label || r.originalName || "Resume"]));

export async function phoneList() {
  const [apps, resumes, access] = await Promise.all([listApplications(), resumeLabels(), phoneStatus()]);
  const elsewhere = appliedElsewhere(apps);
  return {
    applications: apps.map(a => rowView(a, resumes, elsewhere)),
    statuses: PHONE_STATUSES,
    canSend: access.canSend
  };
}

/** One application in full: the email as it is now, and the code that approves exactly it. */
export async function phoneDetail(id) {
  const app = await load(id);
  const [apps, resumeList, access, mail] = await Promise.all([listApplications(), listResumes(), phoneStatus(), gmail.getStatus()]);
  const resumes = new Map(resumeList.map(r => [r.id, r.label || r.originalName || "Resume"]));
  return {
    application: {
      ...rowView(app, resumes, appliedElsewhere(apps)),
      resumeId: app.resumeId || null,
      email: app.email?.body
        ? { to: app.email.to || null, cc: ccOf(app), subject: app.email.subject || "", body: app.email.body, eligibility: app.email.eligibility || null }
        : null,
      code: confirmationCode(app)
    },
    resumes: resumeList.filter(r => r.profile).map(r => ({ id: r.id, label: r.label || r.originalName || "Resume" })),
    statuses: PHONE_STATUSES,
    canSend: access.canSend,
    gmail: { connected: mail.connected, needsReconnect: mail.needsReconnect, email: mail.email }
  };
}

async function load(id) {
  const app = await getApplication(id);
  if (!app) throw problem("NOT_FOUND", "This application no longer exists.", 404);
  return app;
}

async function requireSending() {
  if (!(await phoneStatus()).canSend) {
    throw problem("PHONE_SENDING_OFF", "Sending from your phone is off. Turn it on in ApplyFlow → Settings → Your phone on your computer.", 403);
  }
}

function notScheduled(app, action) {
  if (app.schedule?.status === "scheduled") {
    throw problem("SCHEDULED", `This email is scheduled. Cancel it first, then ${action}.`, 409);
  }
}

// ---------- Always allowed ----------
export async function phoneSetStatus(id, status) {
  const app = await load(id);
  if (!PHONE_STATUSES.includes(status)) throw problem("BAD_STATUS", "Pick one of the statuses shown.");
  notScheduled(app, "change the status");
  return editApplication(app.id, { status });
}

/** Move a scheduled email, or try a failed one again, at a new time. Same email as approved. */
export async function phoneReschedule(id, sendAt, sendAgain = false) {
  const app = await load(id);
  if (!app.schedule) throw problem("NOT_SCHEDULED", "This email isn't scheduled any more.", 409);
  if (!app.email?.body) throw problem("NO_DRAFT", "There is no email to send.");
  const { application, warning } = await scheduleApplication({
    id: app.id, to: app.email.to, cc: ccOf(app), subject: app.email.subject, body: app.email.body,
    resumeId: app.resumeId, sendAt, allowDuplicate: Boolean(app.schedule.allowDuplicate || sendAgain)
  });
  return { application, warning };
}

/** A Google sign-in link for the phone (Gmail's own page; it works on a phone too). */
export async function phoneGmailLink() {
  return gmail.buildAuthUrl();
}

// ---------- Needs "Allow sending from phone" ----------
export async function phoneWriteDraft(id, resumeId) {
  await requireSending();
  const app = await load(id);
  notScheduled(app, "change the email");
  return prepareApplication(app.id, resumeId ? { resumeId } : {});
}

export async function phoneRevise(id, wish) {
  await requireSending();
  const app = await load(id);
  notScheduled(app, "change the email");
  const request = String(wish || "").trim();
  if (!request) throw problem("NO_REQUEST", "Write what you'd like to change.");
  if (request.length > 500) throw problem("NO_REQUEST", "Keep it to a sentence or two.");
  return reviseApplicationEmail(app.id, request);
}

export async function phoneSetRecipient(id, email) {
  await requireSending();
  const app = await load(id);
  notScheduled(app, "change the address");
  const to = String(email || "").trim();
  if (!gmail.EMAIL_RE.test(to)) throw problem("BAD_RECIPIENT", "That email address doesn't look right.");
  // Another address may mean another reader: don't keep greeting the poster by name.
  const body = app.email?.body && fixGreeting(app.email.body, { recruiter: app.job?.recruiter, company: app.job?.company, to, keepOtherNames: true });
  return editApplication(app.id, { email: { to, ...(body ? { body } : {}) }, job: { email: to }, baseUpdatedAt: app.updatedAt });
}

/** Checks before a draft may go out. Throws a clear problem the page can show. */
async function approved(id, code) {
  await requireSending();
  const app = await load(id);
  notScheduled(app, "send it");
  if (!app.email?.body) throw problem("NO_DRAFT", "There is no email yet. Write it first.");
  if (!gmail.EMAIL_RE.test(app.email.to || "")) throw problem("BAD_RECIPIENT", "Add the recruiter's email address first.");
  if (code !== confirmationCode(app)) {
    throw problem("STALE", "This email changed since you opened it. Check the latest version before it goes out.", 409);
  }
  return app;
}

export async function phoneSend(id, code, sendAgain = false) {
  const app = await approved(id, code);
  return sendApplication({
    id: app.id, to: app.email.to, cc: ccOf(app), subject: app.email.subject, body: app.email.body,
    resumeId: app.resumeId, allowDuplicate: sendAgain === true
  });
}

export async function phoneScheduleDraft(id, code, sendAt, sendAgain = false) {
  const app = await approved(id, code);
  return scheduleApplication({
    id: app.id, to: app.email.to, cc: ccOf(app), subject: app.email.subject, body: app.email.body,
    resumeId: app.resumeId, sendAt, allowDuplicate: sendAgain === true
  });
}

export { SendError };
