// ==========================================
// APPLYFLOW AI — shared helpers for extension pages
// (review.html, dashboard.html, popup.html) — load config.js first.
// ==========================================
const API_BASE = APPLYFLOW_API;

// Every call reports whether the server answered, so a page can show a live
// "Live / Offline" badge: listen for the "applyflow:connection" event (detail: "live" | "offline").
function reportConnection(state) {
  window.dispatchEvent(new CustomEvent("applyflow:connection", { detail: state }));
}

/** Call the ApplyFlow backend. Throws Error with .code on failure. */
async function api(path, { method = "GET", body, form, timeout = 30000 } = {}) {
  let response;
  try {
    response = await fetch(API_BASE + path, {
      method,
      headers: await applyflowHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(timeout)
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    if (!timedOut) reportConnection("offline");
    throw Object.assign(new Error(timedOut
      ? "The request took too long. The AI may be busy — please try again."
      : "Can't reach the ApplyFlow server. Check your internet connection and try again."),
      { code: timedOut ? "TIMEOUT" : "BACKEND_OFFLINE" });
  }
  const data = await response.json().catch(() => null);
  if (data) reportConnection("live"); // the server answered (even if with an error message)
  if (!response.ok || !data?.success) {
    throw Object.assign(new Error(data?.error || `Backend error (${response.status}).`),
      { code: data?.errorCode || "BACKEND_ERROR", data, status: response.status });
  }
  return data;
}

/** Open a resume PDF in a new tab (a plain link can't carry the tester ID, so fetch it first). */
async function openResumePdf(resumeId) {
  const tab = window.open("about:blank", "_blank"); // open now, while the click still counts
  try {
    const response = await fetch(`${API_BASE}/api/resumes/${encodeURIComponent(resumeId)}/file`, {
      headers: await applyflowHeaders()
    });
    if (!response.ok) throw new Error("Couldn't load the PDF.");
    const url = URL.createObjectURL(await response.blob());
    if (tab) tab.location.href = url; else window.open(url, "_blank");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    tab?.close();
    toast(error.message || "Couldn't load the PDF.", "error");
  }
}

/** Ask the backend for a Google sign-in link for this tester, then open it. */
async function connectGmail() {
  try {
    const { url } = await api("/api/gmail/connect", { method: "POST" });
    window.open(url, "_blank");
  } catch (error) {
    toast(error.message, "error");
  }
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

function $(selector, root = document) { return root.querySelector(selector); }
function $all(selector, root = document) { return [...root.querySelectorAll(selector)]; }

function formatDate(iso, withTime = false) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) +
    (withTime ? " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "");
}

let toastTimer;
function toast(message, type = "info") {
  let el = document.getElementById("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.setAttribute("role", "status");
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = `show ${type === "error" ? "error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ""; }, type === "error" ? 6000 : 3000);
}

/** Promise-based confirm dialog. Returns true/false. */
function confirmDialog({ title, html, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = `
      <div class="dialog-body">
        <h2 style="font-size:17px;margin-bottom:10px">${esc(title)}</h2>
        <div>${html}</div>
      </div>
      <div class="dialog-actions">
        <button class="btn" value="cancel">Cancel</button>
        <button class="btn ${danger ? "danger" : "primary"}" value="ok">${esc(confirmText)}</button>
      </div>`;
    document.body.appendChild(dialog);
    dialog.addEventListener("click", (e) => {
      const v = e.target.closest("button")?.value;
      if (v) dialog.close(v);
    });
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "ok");
      dialog.remove();
    });
    dialog.showModal();
    dialog.querySelector('button[value="ok"]').focus();
  });
}

const STATUS_STYLE = {
  "Detected": "", "Analysed": "", "Ready to Apply": "warn", "Scheduled": "", "Applied": "ok",
  "Interview": "ok", "Rejected": "danger", "No Response": ""
};
function statusBadge(status) {
  return `<span class="badge ${STATUS_STYLE[status] || ""}"><span class="dot"></span>${esc(status)}</span>`;
}

// Monochrome UI: scores are shown as rings; text uses the normal text colour.
function scoreColor() {
  return "var(--text)";
}

// ==========================================
// ACCOUNT: "Sign in with Google"
// ==========================================
// The Google account (the same Gmail that sends your applications) finds your data again
// after a reinstall or on another browser. The server hands this install its account
// through a one-time attempt ID that only this page knows (never in a URL).
const DASHBOARD_CACHE_KEYS = ["applyflow:dashboard-cache:v1"];

function forgetPageCaches() {
  for (const k of DASHBOARD_CACHE_KEYS) { try { localStorage.removeItem(k); } catch { /* optional */ } }
}

function randomAttempt() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Open Google's sign-in, then wait (up to 10 minutes) for it to finish. Resolves { email }. */
async function signInWithGoogle({ onWaiting } = {}) {
  const attempt = randomAttempt();
  const { url } = await api("/api/account/signin", { method: "POST", body: { attempt } });
  window.open(url, "_blank");
  onWaiting?.();
  const until = Date.now() + 10 * 60 * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    let result;
    try {
      result = await api("/api/account/signin/result", { method: "POST", body: { attempt } });
    } catch { continue; } // offline for a moment: keep waiting
    if (result.done) {
      if (result.user !== await applyflowTesterId()) {
        await applyflowUseTesterId(result.user);
        forgetPageCaches(); // never show the previous account's cached list
      }
      return { email: result.email };
    }
  }
  throw new Error("The sign-in took too long. Please try again.");
}

/** Full-page "Sign in with Google" screen. Reloads the page once signed in. */
function showSignInScreen() {
  if (document.getElementById("signInScreen")) return;
  const screen = document.createElement("div");
  screen.id = "signInScreen";
  screen.className = "signin-screen";
  screen.setAttribute("role", "dialog");
  screen.setAttribute("aria-modal", "true");
  screen.setAttribute("aria-labelledby", "signInTitle");
  screen.innerHTML = `
    <div class="signin-card">
      <img src="icons/icon128.png" alt="" width="56" height="56">
      <h1 id="signInTitle">Sign in to ApplyFlow</h1>
      <p>Use the Gmail account you apply from. It keeps your applications, resumes and settings safe, so they come back if you reinstall ApplyFlow or use another browser, and it's the account your applications are sent from.</p>
      <p class="muted small">ApplyFlow only asks Google for permission to <b>send</b> email. It can't read your inbox, and your password is never shared. While ApplyFlow is in testing, your Gmail address must be added as a tester first, and Google will say <i>“Google hasn't verified this app”</i>: click <b>Continue</b>.</p>
      <button class="btn primary" id="signInGo">Sign in with Google</button>
      <p class="small" id="signInStatus" aria-live="polite"></p>
    </div>`;
  document.body.appendChild(screen);
  const go = screen.querySelector("#signInGo");
  const status = screen.querySelector("#signInStatus");
  go.focus();
  go.onclick = async () => {
    go.disabled = true;
    status.textContent = "";
    try {
      const { email } = await signInWithGoogle({
        onWaiting: () => { status.textContent = "Finish signing in on the Google tab, then come back here."; }
      });
      status.textContent = `Signed in${email ? ` as ${email}` : ""}. Loading your ApplyFlow…`;
      location.reload();
    } catch (error) {
      status.textContent = error.message;
      go.disabled = false;
    }
  };
}

/** Pages call this on start: shows the sign-in screen if this browser isn't signed in. */
async function requireSignIn() {
  try {
    const { account } = await api("/api/account", { timeout: 15000 });
    if (account.signedIn) return account;
    showSignInScreen();
  } catch { /* offline: the page shows that itself; ask again next time */ }
  return null;
}

/** Sign out on this browser. Your data stays in your account; sign in again any time. */
async function signOutOfApplyFlow() {
  await applyflowForgetTesterId();
  forgetPageCaches();
  location.reload();
}
