// ApplyFlow on your phone: what's scheduled, what was sent, and "cancel sending".
// The private link carries the key after "#k=". The key stays in the address (so "Add to
// Home Screen" keeps working) and in this browser's storage; it is never sent anywhere
// except as the Authorization header to ApplyFlow.
(() => {
  const STORE = "applyflow-phone-key";
  const SHOW = 8;
  const $ = (s) => document.querySelector(s);
  const app = $("#app");
  let data = null;
  let open = {};          // which lists are expanded
  let loading = false;

  function readKey() {
    const fromLink = new URLSearchParams(location.hash.slice(1)).get("k");
    if (fromLink) {
      try { localStorage.setItem(STORE, fromLink); } catch {}
      return fromLink;
    }
    try { return localStorage.getItem(STORE); } catch { return null; }
  }
  const key = readKey();

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function when(iso, { inSentence = false } = {}) {
    const d = new Date(iso);
    const day = new Date(d); day.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((day - today) / 86400000);
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const word = (w) => (inSentence ? w.toLowerCase() : w);
    if (diff === 0) return `${word("Today")}, ${time}`;
    if (diff === 1) return `${word("Tomorrow")}, ${time}`;
    if (diff === -1) return `${word("Yesterday")}, ${time}`;
    return `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
  }

  async function call(path, options = {}) {
    const res = await fetch(path, { ...options, headers: { Authorization: `Bearer ${key}` }, cache: "no-store" });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) throw Object.assign(new Error(body.error || "This link no longer works."), { code: "BAD_LINK" });
    if (!res.ok || body.success === false) throw new Error(body.error || "ApplyFlow didn't answer. Check your connection and try again.");
    return body;
  }

  function toast(text) {
    const t = $("#toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
  }

  function noLink(message) {
    try { localStorage.removeItem(STORE); } catch {}
    app.innerHTML = `<div class="state"><h1>Open your phone link</h1>
      <p>${esc(message || "This page needs your private link.")}</p>
      <p>On your computer, open ApplyFlow → Settings → <b>Your phone</b> and send yourself the link.</p></div>`;
  }

  function item(a, kind) {
    const who = a.to ? `To ${esc(a.to)}` : "No email address yet";
    let line = "";
    if (kind === "scheduled") line = `<div class="when soon">Sends ${esc(when(a.schedule.sendAt, { inSentence: true }))}</div>`;
    if (kind === "failed") line = `<div class="when failed">Didn't send${a.schedule?.sendAt ? ` (was due ${esc(when(a.schedule.sendAt, { inSentence: true }))})` : ""}</div>
      ${a.schedule?.error ? `<div class="error">${esc(a.schedule.error)}</div>` : ""}`;
    if (kind === "sent") line = `<div class="when sent">Sent ${esc(when(a.appliedAt, { inSentence: true }))}</div>`;
    if (kind === "draft") line = `<div class="meta">${esc(a.status)}${a.foundAt ? `, found ${esc(when(a.foundAt, { inSentence: true }))}` : ""}</div>`;
    return `<div class="item">
      <div class="job">${esc(a.job)}${a.company ? ` <span class="company">at ${esc(a.company)}</span>` : ""}</div>
      <div class="meta">${who}</div>
      ${a.subject && kind !== "draft" ? `<div class="meta">${esc(a.subject)}</div>` : ""}
      ${line}
      ${kind === "scheduled" ? `<div class="actions"><button class="btn danger" data-cancel="${esc(a.id)}">Cancel sending</button></div>` : ""}
    </div>`;
  }

  function section(id, title, items, kind, hint) {
    if (!items.length) return "";
    const shown = open[id] ? items : items.slice(0, SHOW);
    return `<section aria-labelledby="h-${id}">
      <h2 id="h-${id}">${esc(title)} <span class="count">${items.length}</span></h2>
      ${hint ? `<p class="hint">${esc(hint)}</p>` : ""}
      <div class="list">${shown.map((a) => item(a, kind)).join("")}
        ${items.length > shown.length ? `<button class="more" data-more="${id}">Show all ${items.length}</button>` : ""}
      </div></section>`;
  }

  function render() {
    const apps = data.applications;
    const scheduled = apps.filter((a) => a.schedule?.status === "scheduled").sort((a, b) => Date.parse(a.schedule.sendAt) - Date.parse(b.schedule.sendAt));
    const failed = apps.filter((a) => a.schedule?.status === "failed");
    const sent = apps.filter((a) => a.appliedAt).sort((a, b) => Date.parse(b.appliedAt) - Date.parse(a.appliedAt));
    const drafts = apps.filter((a) => !a.appliedAt && !a.schedule && ["Detected", "Analysed", "Ready to Apply"].includes(a.status));

    const parts = [];
    if (scheduled.length) parts.push(`${scheduled.length} scheduled`);
    if (failed.length) parts.push(`${failed.length} didn't send`);
    parts.push(`${sent.length} sent`);
    const next = scheduled[0] ? `Next one goes out ${when(scheduled[0].schedule.sendAt, { inSentence: true })}.` : "Nothing is scheduled right now.";

    app.innerHTML = `
      <div class="summary"><h1>Your applications</h1><p>${esc(parts.join(", "))}. ${esc(next)}</p></div>
      ${section("scheduled", "Scheduled", scheduled, "scheduled", "These go out by themselves at the time shown.")}
      ${section("failed", "Didn't send", failed, "failed", "Open ApplyFlow on your computer to fix these and try again.")}
      ${section("sent", "Sent", sent, "sent")}
      ${section("drafts", "Not sent yet", drafts, "draft")}
      ${apps.length ? "" : `<div class="state"><p>No applications yet. They show up here once ApplyFlow finds a hiring post for you.</p></div>`}
      <p class="updated">Updated ${esc(new Date(data.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }))}</p>`;
  }

  async function load({ quiet = false } = {}) {
    if (loading) return;
    loading = true;
    $("#refresh").classList.add("spinning");
    try {
      const body = await call("/phone-api/applications");
      data = { applications: body.applications, at: Date.now() };
      render();
    } catch (error) {
      if (error.code === "BAD_LINK") return noLink(error.message);
      if (!data) app.innerHTML = `<div class="state"><p>${esc(error.message)}</p></div>`;
      else if (!quiet) toast(error.message);
    } finally {
      loading = false;
      $("#refresh").classList.remove("spinning");
    }
  }

  async function cancel(id) {
    const a = data.applications.find((x) => x.id === id);
    if (!a) return;
    $("#confirmText").textContent = `${a.job}${a.company ? ` at ${a.company}` : ""}, due ${when(a.schedule.sendAt, { inSentence: true })}. The draft is kept, so you can schedule it again from your computer.`;
    const dialog = $("#confirm");
    dialog.returnValue = "";
    dialog.showModal();
    const answer = await new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true }));
    if (answer !== "yes") return;

    const button = app.querySelector(`[data-cancel="${CSS.escape(id)}"]`);
    if (button) { button.disabled = true; button.textContent = "Cancelling…"; }
    try {
      const { result, application } = await call(`/phone-api/applications/${encodeURIComponent(id)}/schedule`, { method: "DELETE" });
      data.applications = data.applications.map((x) => (x.id === id ? application : x));
      render();
      toast(result === "cancelled" ? "Cancelled. The draft is kept."
        : result === "already_sent" ? "Too late to cancel: it was just sent."
        : "This email wasn't scheduled any more.");
    } catch (error) {
      if (error.code === "BAD_LINK") return noLink(error.message);
      toast(error.message);
      render();
    }
  }

  app.addEventListener("click", (e) => {
    const c = e.target.closest("[data-cancel]");
    if (c) return cancel(c.dataset.cancel);
    const m = e.target.closest("[data-more]");
    if (m) { open[m.dataset.more] = true; render(); }
  });
  $("#refresh").addEventListener("click", () => load());
  document.addEventListener("visibilitychange", () => { if (!document.hidden && key) load({ quiet: true }); });
  setInterval(() => { if (!document.hidden && key) load({ quiet: true }); }, 60_000);

  if (!key) noLink(); else load();
})();
