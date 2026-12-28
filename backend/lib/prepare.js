// ==========================================
// PREPARING AN APPLICATION — match the resumes + draft the email
// ==========================================
// One place, used by the extension (POST /api/applications/:id/prepare) and by Muse
// (lib/muse-tools.js), so both get exactly the same ApplyFlow-written email.
import { getApplication, modifyApplication, assertFresh, ApplicationError } from "./applications.js";
import { listResumes } from "./resumes.js";
import { getSettings } from "./settings.js";
import { aboutMeForPrompt } from "./about-me.js";
import { ccFromPost, cleanCc } from "./recipients.js";
import { analyzeJobPost, matchResumes, writeEmail, draftApplication } from "./ai.js";

/** Returns the updated application. */
export async function prepareApplication(id, { resumeId, rematch, regenerateEmail } = {}) {
  let record = await getApplication(id);
  if (!record) throw new ApplicationError("NOT_FOUND", "Application not found.", 404);

  // If this record only has local (regex) data, try Gemini once more.
  if (record.analysisSource !== "gemini") {
    try {
      const { job, model } = await analyzeJobPost(record.postText);
      record = await modifyApplication(record.id, (a) => {
        a.job = job; a.analysisSource = "gemini"; a.analysedWith = model;
        if (a.status === "Detected") a.status = "Analysed";
      });
    } catch (error) {
      console.warn(`ApplyFlow AI: re-analysis still failing [${error.code}] - using local data.`);
    }
  }
  if (!record.job) {
    throw new ApplicationError("NO_JOB_DATA", "No job details available for this post yet.", 422);
  }

  const resumes = await listResumes();
  const analysed = resumes.filter(r => r.profile);
  if (!analysed.length) {
    throw new ApplicationError("NO_RESUMES", resumes.length
      ? "Your resumes are still being analysed (or analysis failed). Check the Resumes tab in the dashboard."
      : "Upload at least one resume in the dashboard first.");
  }

  const exists = (id) => analysed.some(r => r.id === id);
  const libraryKey = analysed.map(r => `${r.id}:${r.hash}`).sort().join(",");
  const userChoice = (exists(resumeId) && resumeId) || (exists(record.resumeId) && record.resumeId) || null;
  const needMatch = rematch || !record.match || record.match.libraryKey !== libraryKey;
  const emailFor = (id) => !regenerateEmail && record.email?.body && record.email.resumeId === id;
  const settings = await getSettings();
  const now = () => new Date().toISOString();
  const to = record.email?.to || record.job.email || "";
  const cc = record.email?.cc ? cleanCc(record.email.cc, to) : ccFromPost(record.postText, to);
  const makeEmail = (generated, forResumeId) => ({
    to,
    cc,
    subject: generated.subject,
    body: generated.body,
    eligibility: generated.eligibility || null,
    resumeId: forResumeId,
    generatedWith: generated.model,
    generatedAt: now()
  });

  const profileText = await aboutMeForPrompt(settings);
  let match = record.match;
  let email = record.email;
  let chosenId;
  const started = Date.now();

  if (needMatch && !(userChoice && emailFor(userChoice))) {
    // Score resumes + write the email (in parallel when the resume is already known).
    const draft = await draftApplication({
      job: record.job, to, postText: record.postText, resumes: analysed, settings, preferredResumeId: userChoice, profileText
    });
    match = { rankings: draft.rankings, recommendedResumeId: draft.recommendedResumeId, model: draft.model, libraryKey, matchedAt: now() };
    chosenId = draft.emailResumeId;
    email = makeEmail(draft, chosenId);
  } else {
    if (needMatch) {
      // Only the scores are stale (e.g. "Re-run matching") — keep the user's email.
      const result = await matchResumes(record.job, analysed);
      match = { ...result, libraryKey, matchedAt: now() };
    }
    // Resume choice — user override > previous choice > AI recommendation.
    chosenId = userChoice || match.recommendedResumeId;
    if (!emailFor(chosenId)) {
      const generated = await writeEmail({
        job: record.job,
        to,
        postText: record.postText,
        resume: analysed.find(r => r.id === chosenId),
        settings,
        profileText
      });
      email = makeEmail(generated, chosenId);
    }
  }
  console.log(`ApplyFlow AI: application prepared in ${((Date.now() - started) / 1000).toFixed(1)}s.`);

  record = await modifyApplication(record.id, (a) => {
    a.match = match;
    a.resumeId = chosenId;
    a.email = email;
    if (["Detected", "Analysed"].includes(a.status)) {
      a.status = "Ready to Apply";
      a.history.push({ at: new Date().toISOString(), event: "prepared" });
    }
  });
  return record;
}

/**
 * Rewrite the current email the way the candidate asked ("make it shorter").
 * The recipient, the resume and the sign-off stay the same.
 */
export async function reviseApplicationEmail(id, request) {
  const record = await getApplication(id);
  if (!record) throw new ApplicationError("NOT_FOUND", "Application not found.", 404);
  if (!record.email?.body) throw new ApplicationError("NO_DRAFT", "There is no email draft to change yet.");
  const resume = (await listResumes()).find(r => r.id === record.resumeId && r.profile);
  if (!resume) throw new ApplicationError("NO_RESUME", "The resume for this email was removed. Please choose another one.");
  const settings = await getSettings();
  const generated = await writeEmail({
    job: record.job, to: record.email.to, postText: record.postText, resume, settings,
    profileText: await aboutMeForPrompt(settings),
    revision: { subject: record.email.subject, body: record.email.body, request }
  });
  return modifyApplication(id, (a) => {
    assertFresh(a, record.updatedAt); // edited in the dashboard meanwhile: don't overwrite that
    a.email = {
      ...a.email, subject: generated.subject, body: generated.body, eligibility: generated.eligibility,
      generatedWith: generated.model, generatedAt: new Date().toISOString()
    };
    a.history.push({ at: new Date().toISOString(), event: "email rewritten on request" });
  });
}
