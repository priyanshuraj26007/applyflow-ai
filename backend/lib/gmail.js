// ==========================================
// GMAIL — OAUTH 2.0 + SENDING
// ==========================================
// OAuth client types (Google Cloud → Credentials):
//  - Hosted (PUBLIC_URL set, e.g. on Vercel): a "Web application" client whose
//    redirect URI is <PUBLIC_URL>/auth/google/callback.
//  - On your own PC: a "Desktop app" client, redirect http://127.0.0.1:<PORT>/auth/google/callback.
// PKCE + a random one-time `state`. We request only: gmail.send (send mail) +
// openid/email (show which account). We never see the user's Google password.
// Each tester's refresh token lives in THEIR "gmail-tokens" document (lib/store.js).
//
// Sign-in flow (hosted): the extension calls POST /api/gmail/connect with its tester ID
// → we remember { state → tester, verifier } in the shared "_oauth" space → the
// extension opens Google's page → Google redirects to /auth/google/callback?state=…
// (no tester ID in any URL) → we look up the tester by `state`, work out whose ApplyFlow
// account this Google account is (lib/account.js) and save the tokens in that space.
// "Sign in with Google" is the same flow with an `attempt` ID, so a new install can
// collect its account afterwards.
import crypto from "node:crypto";
import { readJson, updateJson, deleteJson } from "./store.js";
import { currentUserId, runAsUser } from "./context.js";
import { cleanCc } from "./recipients.js";
import { identityFromIdToken, resolveAccount, recordHandoff } from "./account.js";

const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.send"];
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SEND_URL = "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media";

export class GmailError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const RECONNECT_MESSAGE = "Gmail access expired or was revoked. Please reconnect Gmail in the dashboard.";
const OAUTH_SPACE = { user: "_oauth" };
const STATUS_TIMEOUT_MS = 5000; // a status check must not hold up the dashboard
const STATE_TTL_MS = 10 * 60 * 1000; // sign-in links expire after 10 minutes

function config() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const base = (process.env.PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, "");
  return { clientId, clientSecret, redirectUri: `${base}/auth/google/callback` };
}

export function isConfigured() {
  const { clientId, clientSecret } = config();
  return Boolean(clientId && clientSecret);
}

/**
 * "Connected" means Google still accepts the sign-in, not just that we saved one.
 * Google is only asked when the ~1 hour access token has run out, and never again
 * once it has said no (needsReconnect is saved until the tester signs in again).
 */
export async function getStatus() {
  const tokens = await readJson("gmail-tokens", null);
  const signedIn = Boolean(tokens?.refresh_token);
  let needsReconnect = signedIn && Boolean(tokens.needsReconnect);
  if (signedIn && !needsReconnect && isConfigured()) {
    try {
      await getAccessToken({ timeoutMs: STATUS_TIMEOUT_MS });
    } catch (error) {
      // Google unreachable or slow is not a lost sign-in: keep the last known answer.
      if (error.code === "GMAIL_RECONNECT") needsReconnect = true;
      else console.warn(`ApplyFlow AI: could not check the Gmail sign-in: ${error.message}`);
    }
  }
  const connected = signedIn && !needsReconnect;
  return {
    configured: isConfigured(),
    connected,
    needsReconnect,
    email: tokens?.email || null,
    connectedAt: connected ? tokens.connectedAt || null : null
  };
}

/** Step 1: remember who is signing in, then build Google's consent URL. */
export async function buildAuthUrl({ attempt = null } = {}) {
  if (!isConfigured()) {
    throw new GmailError("GMAIL_NOT_CONFIGURED",
      "Gmail sending is not set up on the ApplyFlow server yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).", 400);
  }
  const { clientId, redirectUri } = config();
  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  await updateJson(`state-${state}`, null, () => ({
    value: { user: currentUserId(), verifier, attempt, createdAt: Date.now() }, result: null
  }), OAUTH_SPACE);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });
  return `${AUTH_URL}?${params}`;
}

async function tokenRequest(params, timeoutMs = 15000) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data.error || `HTTP ${response.status}`;
    if (reason === "invalid_grant") {
      throw new GmailError("GMAIL_RECONNECT", RECONNECT_MESSAGE, 401);
    }
    throw new GmailError("GMAIL_TOKEN_ERROR", `Google sign-in failed (${reason}).`, 502);
  }
  return data;
}

/** Step 2: Google redirects back with ?code&state — exchange for tokens. */
export async function handleCallback({ code, state, error }) {
  if (error) throw new GmailError("GMAIL_DENIED", `Google sign-in was cancelled (${error}).`);
  const validState = typeof state === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(state);
  const entry = validState ? await readJson(`state-${state}`, null, OAUTH_SPACE) : null;
  if (validState) await deleteJson(`state-${state}`, OAUTH_SPACE);   // one use only
  if (!entry || !code || Date.now() - entry.createdAt > STATE_TTL_MS) {
    throw new GmailError("GMAIL_BAD_STATE", "This sign-in link is invalid or expired. Please try connecting again.");
  }
  const data = await exchangeCode(code, entry.verifier);
  // Whose account is this Google account? Refuses a second Google account for one space.
  const { sub, email } = identityFromIdToken(data.id_token);
  const user = await resolveAccount({ requester: entry.user, sub, email });
  await runAsUser(user, () => saveTokens(data, email));
  if (entry.attempt) await recordHandoff(entry.attempt, { requester: entry.user, user, email });
  return { email, user };
}

async function exchangeCode(code, verifier) {
  const { clientId, clientSecret, redirectUri } = config();
  const data = await tokenRequest({
    code, client_id: clientId, client_secret: clientSecret,
    redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier
  });

  if (!String(data.scope || "").includes("gmail.send")) {
    throw new GmailError("GMAIL_SCOPE", "Gmail send permission was not granted. Please tick the Gmail checkbox on Google's consent screen.");
  }

  return data;
}

async function saveTokens(data, email) {
  await updateJson("gmail-tokens", null, (current) => ({
    value: {
      refresh_token: data.refresh_token || current?.refresh_token,
      access_token: data.access_token,
      expiry: Date.now() + (data.expires_in || 3600) * 1000,
      email,
      connectedAt: new Date().toISOString()
    },
    result: null
  }));
}

/** Change the saved sign-in, unless the tester reconnected or disconnected meanwhile. */
async function updateSignIn(refreshToken, changes) {
  await updateJson("gmail-tokens", null, (current) => ({
    value: current?.refresh_token === refreshToken ? { ...current, ...changes } : current || {},
    result: null
  }));
}

async function getAccessToken({ timeoutMs } = {}) {
  const tokens = await readJson("gmail-tokens", null);
  if (!tokens?.refresh_token) throw new GmailError("GMAIL_NOT_CONNECTED", "Connect your Gmail account in the dashboard first.", 401);
  if (tokens.needsReconnect) throw new GmailError("GMAIL_RECONNECT", RECONNECT_MESSAGE, 401);
  if (tokens.access_token && tokens.expiry - Date.now() > 60000) return tokens.access_token;

  const { clientId, clientSecret } = config();
  let data;
  try {
    data = await tokenRequest({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: tokens.refresh_token, grant_type: "refresh_token"
    }, timeoutMs);
  } catch (error) {
    if (error.code === "GMAIL_RECONNECT") await updateSignIn(tokens.refresh_token, { needsReconnect: true });
    throw error;
  }
  await updateSignIn(tokens.refresh_token, {
    access_token: data.access_token, expiry: Date.now() + (data.expires_in || 3600) * 1000
  });
  return data.access_token;
}

export async function disconnect() {
  const tokens = await readJson("gmail-tokens", null);
  if (tokens?.refresh_token) {
    await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token }),
      signal: AbortSignal.timeout(10000)
    }).catch(() => {});
  }
  await updateJson("gmail-tokens", null, () => ({ value: {}, result: null }));
}

// ------------------------------------------
// MIME MESSAGE BUILDER
// ------------------------------------------
export const EMAIL_RE = /^[^\s@<>(),;:"\[\]\\]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

const noNewlines = (v) => String(v || "").replace(/[\r\n]+/g, " ").trim();

function encodeHeader(value) {
  const v = noNewlines(value);
  // RFC 2047 for non-ASCII (e.g. "–" dashes, accented names)
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

const wrap76 = (b64) => b64.replace(/.{76}(?=.)/g, "$&\r\n");
const b64 = (text) => wrap76(Buffer.from(text, "utf8").toString("base64"));

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[c]);

/**
 * Turn the plain-text email into clean, professional HTML:
 * blank lines → paragraphs, single line breaks → <br>, links clickable.
 * Everything is escaped first, so nothing in the text can inject HTML.
 */
export function textToHtml(body) {
  const paragraphs = String(body || "").replace(/\r/g, "").trim().split(/\n\s*\n/);
  const html = paragraphs.map((p) => {
    const safe = escapeHtml(p.trim())
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#4338CA;text-decoration:none">$1</a>')
      .replace(/\n/g, "<br>");
    return `<p style="margin:0 0 14px 0">${safe}</p>`;
  }).join("\n");
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1f2937">
${html}
</div></body></html>`;
}

export function buildMimeMessage({ to, cc, subject, body, attachment }) {
  const recipient = noNewlines(to);
  if (!EMAIL_RE.test(recipient)) throw new GmailError("BAD_RECIPIENT", "The recipient email address is not valid.");
  const copies = cleanCc(cc, recipient);
  const badCopy = copies.find(c => !EMAIL_RE.test(c));
  if (badCopy) throw new GmailError("BAD_RECIPIENT", `The CC address "${badCopy}" is not valid.`);
  if (!noNewlines(subject)) throw new GmailError("EMPTY_SUBJECT", "The email subject is empty.");
  if (!String(body || "").trim()) throw new GmailError("EMPTY_BODY", "The email body is empty.");

  // Structure:  mixed ─┬─ alternative ─┬─ text/plain  (old email apps)
  //                    │               └─ text/html   (Gmail, Outlook… — what people see)
  //                    └─ application/pdf (resume)
  const boundary = `applyflow_${crypto.randomBytes(12).toString("hex")}`;
  const altBoundary = `applyflow_alt_${crypto.randomBytes(12).toString("hex")}`;
  const lines = [
    `To: ${recipient}`,
    ...(copies.length ? [`Cc: ${copies.join(", ")}`] : []),
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(String(body).replace(/\r?\n/g, "\r\n")),
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(textToHtml(body)),
    `--${altBoundary}--`
  ];

  if (attachment) {
    const filename = noNewlines(attachment.filename).replace(/"/g, "'") || "resume.pdf";
    lines.push(
      `--${boundary}`,
      `Content-Type: application/pdf; name="${encodeHeader(filename)}"`,
      `Content-Disposition: attachment; filename="${encodeHeader(filename)}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrap76(attachment.content.toString("base64"))
    );
  }
  lines.push(`--${boundary}--`, "");
  return lines.join("\r\n");
}

/** Send a message through the connected Gmail account. */
export async function sendEmail(message) {
  const mime = buildMimeMessage(message);
  const accessToken = await getAccessToken();
  const response = await fetch(SEND_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "message/rfc822" },
    body: mime,
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data?.error?.message || `HTTP ${response.status}`;
    if (response.status === 401) {
      // Forget the refused access token, so the next status check asks Google again.
      const tokens = await readJson("gmail-tokens", null);
      if (tokens?.access_token === accessToken) await updateSignIn(tokens.refresh_token, { access_token: null, expiry: 0 });
      throw new GmailError("GMAIL_RECONNECT", "Gmail access expired. Please reconnect Gmail.", 401);
    }
    if (response.status === 403) throw new GmailError("GMAIL_FORBIDDEN", `Gmail refused to send: ${reason}`, 403);
    throw new GmailError("GMAIL_SEND_FAILED", `Gmail could not send the email: ${reason}`, 502);
  }
  return { messageId: data.id, threadId: data.threadId };
}
