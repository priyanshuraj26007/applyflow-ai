// ==========================================
// APPROVAL — the code for one exact version of an application email
// ==========================================
// Muse and the phone page may only send the version the user last looked at. The code
// covers the address, CC, subject, text and resume, and it also changes once the email
// is sent, so a repeated "send" can't send it twice.
import crypto from "node:crypto";
import { cleanCc } from "./recipients.js";

/** CC addresses of an application's email. */
export const ccOf = (app) => cleanCc(app.email?.cc, app.email?.to);

export function confirmationCode(app) {
  const parts = [app.id, app.email?.to, ccOf(app), app.email?.subject, app.email?.body, app.resumeId, app.sentMessageId || ""];
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);
}
