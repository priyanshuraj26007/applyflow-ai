// ApplyFlow on your phone. The private link carries the key after "#k=". The key stays in
// the address (so "Add to Home Screen" keeps working) and in this browser's storage; it is
// only ever sent to ApplyFlow, as the Authorization header.
(() => {
  const STORE = "applyflow-phone-key";
  const SHOW = 8;
  const DRAFT_STATUSES = ["Detected", "Analysed", "Ready to Apply"];
  const $ = (s, root = document) => root.querySelector(s);
  const listEl = $("#app");
  const detailEl = $("#detail");

  let list = null;          // { applications, statuses, canSend, at }
  let detail = null;        // the open application, from the server
  let filter = "all";
  let search = "";
  let expanded = {};
  let loading = false;

  // ---------- Key ----------
  function readKey() {
    const fromLink = new URLSearchParams(location.hash.slice(1)).get("k");
    if (fromLink) {
      try { localStorage.setItem(STORE, fromLink); } catch {}
      return fromLink;
    }
    try { return localStorage.getItem(STORE); } catch { return null; }
  }
  const key = readKey();

  // ---------- Helpers ----------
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
  const dayOnly = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

  /** Value for <input type="datetime-local"> in the phone's own time zone. */
  function localInput(date) {
    const p = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
  }
  function inMinutes(m) {
    const d = new Date(Date.now() + m * 60000);
    d.setSeconds(0, 0);
    return d;
  }
  const maxInput = () => localInput(new Date(Date.now() + 6 * 86400000 - 60000));

  async function call(path, { method = "GET", body } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method, cache: "no-store",
        headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch {
      throw new Error("Can't reach ApplyFlow. Check your connection and try again.");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw Object.assign(new Error(data.error || "This link no longer works."), { code: "BAD_LINK" });
    if (!res.ok || data.success === false) {
      throw Object.assign(new Error(data.error || "ApplyFlow didn't answer. Try again."), { code: data.errorCode, duplicates: data.duplicates });
    }
    return data;
  }

  function toast(text) {
    const t = $("#toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
  }

  /** A bottom sheet that asks one question. Resolves true for yes. */
  function ask({ title, text, yes, danger = false, no = "Not now" }) {
    const sheet = $("#sheet");
    $("#sheetTitle").textContent = title;
    $("#sheetText").textContent = text;
    $("#sheetYes").textContent = yes;
    $("#sheetYes").className = `btn ${danger ? "danger" : "primary"}`;
    $("#sheetNo").textContent = no;
    sheet.returnValue = "";
    sheet.showModal();
    return new Promise((resolve) => sheet.addEventListener("close", () => resolve(sheet.returnValue === "yes"), { once: true }));
  }

  function noLink(message) {
    try { localStorage.removeItem(STORE); } catch {}
    closeDetail(false);
    listEl.innerHTML = `<div class="state"><h1>Open your phone link</h1>
      <p>${esc(message || "This page needs your private link.")}</p>
      <p>On your computer, open ApplyFlow → Settings → <b>Your phone</b> and send yourself the link.</p></div>`;
  }

  /** Run an action from a button: busy text, errors as a toast, the link check. */
  async function busy(button, text, fn) {
    const old = button?.textContent;
    if (button) { button.disabled = true; button.textContent = text; }
    try {
      return await fn();
    } catch (error) {
      if (error.code === "BAD_LINK") noLink(error.message);
      else throw error;
    } finally {
      if (button && button.isConnected) { button.disabled = false; button.textContent = old; }
    }
  }

  // ---------- Groups ----------
  const kindOf = (a) =>
    a.schedule?.status === "scheduled" ? "scheduled"
    : a.schedule?.status === "failed" ? "failed"
    : a.appliedAt ? "sent"
    : DRAFT_STATUSES.includes(a.status) ? "draft" : "other";

  const FILTERS = [
    ["all", "All"], ["scheduled", "Scheduled"], ["failed", "Didn't send"], ["draft", "Not sent yet"],
    ["Applied", "Applied"], ["Interview", "Interview"], ["Rejected", "Rejected"], ["No Response", "No response"]
  ];
  const matchesFilter = (a) => filter === "all" ? true
    : ["scheduled", "failed", "draft"].includes(filter) ? kindOf(a) === filter
    : a.status === filter;
  const matchesSearch = (a) => !search || `${a.job} ${a.company || ""} ${a.to || ""}`.toLowerCase().includes(search);

  // ---------- List ----------
  function row(a) {
    const kind = kindOf(a);
    let line = "";
    if (kind === "scheduled") line = `<div class="when soon">Sends ${esc(when(a.schedule.sendAt, { inSentence: true }))}</div>`;
    else if (kind === "failed") line = `<div class="when failed">Didn't send${a.schedule.error ? `: ${esc(a.schedule.error)}` : ""}</div>`;
    else if (kind === "sent") line = `<div class="when sent">${a.status === "Applied" ? "Sent" : `${esc(a.status)}, sent`} ${esc(when(a.appliedAt, { inSentence: true }))}</div>`;
    else line = `<div class="meta">${esc(a.status)}${a.hasDraft ? ", email written" : ""}</div>`;
    return `<button class="item" data-open="${esc(a.id)}">
      <div class="job">${esc(a.job)}${a.company ? ` <span class="company">at ${esc(a.company)}</span>` : ""}</div>
      <div class="meta">${a.to ? `To ${esc(a.to)}` : "No email address yet"}</div>
      ${a.alreadyAppliedAt ? `<div class="badge warn">Already applied on ${esc(dayOnly(a.alreadyAppliedAt))}</div>` : ""}
      ${line}
    </button>`;
  }

  function section(id, title, items, hint) {
    if (!items.length) return "";
    const shown = expanded[id] ? items : items.slice(0, SHOW);
    return `<section aria-labelledby="h-${id}">
      <h2 id="h-${id}">${esc(title)} <span class="count">${items.length}</span></h2>
      ${hint ? `<p class="hint">${esc(hint)}</p>` : ""}
      <div class="list">${shown.map(row).join("")}
        ${items.length > shown.length ? `<button class="more" data-more="${id}">Show all ${items.length}</button>` : ""}
      </div></section>`;
  }

  function stats(apps) {
    const weekAgo = Date.now() - 7 * 86400000;
    const sent = apps.filter((a) => a.appliedAt);
    const thisWeek = sent.filter((a) => Date.parse(a.appliedAt) >= weekAgo).length;
    const heard = sent.filter((a) => ["Interview", "Rejected"].includes(a.status)).length;
    const interviews = sent.filter((a) => a.status === "Interview");
    const byResume = new Map();
    for (const a of interviews) if (a.resume) byResume.set(a.resume, (byResume.get(a.resume) || 0) + 1);
    const best = [...byResume].sort((x, y) => y[1] - x[1])[0];
    const rate = sent.length ? Math.round((heard / sent.length) * 100) : 0;
    return `<div class="stats" role="group" aria-label="Your numbers">
      <div class="stat"><b>${thisWeek}</b><span>sent this week</span></div>
      <div class="stat"><b>${sent.length ? `${rate}%` : "–"}</b><span>heard back</span></div>
      <div class="stat"><b>${interviews.length}</b><span>${interviews.length === 1 ? "interview" : "interviews"}</span></div>
    </div>
    ${best ? `<p class="stats-note">Most interviews came from your <b>${esc(best[0])}</b> resume (${best[1]}).</p>`
      : sent.length ? `<p class="stats-note">“Heard back” counts applications you marked Interview or Rejected.</p>` : ""}`;
  }

  function renderList() {
    if (!list) return;
    const apps = list.applications;
    const scheduled = apps.filter((a) => kindOf(a) === "scheduled").sort((a, b) => Date.parse(a.schedule.sendAt) - Date.parse(b.schedule.sendAt));
    const failed = apps.filter((a) => kindOf(a) === "failed");
    const sent = apps.filter((a) => a.appliedAt).sort((a, b) => Date.parse(b.appliedAt) - Date.parse(a.appliedAt));
    const drafts = apps.filter((a) => kindOf(a) === "draft");

    const next = scheduled[0] ? `Next one goes out ${when(scheduled[0].schedule.sendAt, { inSentence: true })}.` : "Nothing is scheduled right now.";
    const chips = FILTERS.map(([id, label]) => `<button class="chip${filter === id ? " on" : ""}" data-filter="${esc(id)}" aria-pressed="${filter === id}">${esc(label)}</button>`).join("");
    const focused = filter !== "all" || search;
    const found = apps.filter((a) => matchesFilter(a) && matchesSearch(a));

    listEl.innerHTML = `
      <div class="summary"><h1>Your applications</h1><p>${esc(next)}</p></div>
      ${stats(apps)}
      <div class="tools">
        <input type="search" id="search" placeholder="Search company, role or email" value="${esc(search)}" aria-label="Search applications" autocomplete="off">
        <div class="chips" role="toolbar" aria-label="Filter">${chips}</div>
      </div>
      ${focused
        ? (found.length ? section("found", "Results", found) : `<div class="state"><p>Nothing matches. Try another word or filter.</p></div>`)
        : `${section("scheduled", "Scheduled", scheduled, "These go out by themselves at the time shown. Tap one to move or cancel it.")}
           ${section("failed", "Didn't send", failed, "Tap one to fix it and try again.")}
           ${section("drafts", "Not sent yet", drafts)}
           ${section("sent", "Sent", sent)}
           ${apps.length ? "" : `<div class="state"><p>No applications yet. They show up here once ApplyFlow finds a hiring post for you.</p></div>`}`}
      <p class="updated">Updated ${esc(new Date(list.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }))}</p>`;
  }

  async function loadList({ quiet = false } = {}) {
    if (loading) return;
    loading = true;
    $("#refresh").classList.add("spinning");
    try {
      list = { ...(await call("/phone-api/applications")), at: Date.now() };
      renderList();
    } catch (error) {
      if (error.code === "BAD_LINK") return noLink(error.message);
      if (!list) listEl.innerHTML = `<div class="state"><p>${esc(error.message)}</p></div>`;
      else if (!quiet) toast(error.message);
    } finally {
      loading = false;
      $("#refresh").classList.remove("spinning");
    }
  }

  // ---------- Detail ----------
  async function openDetail(id, { push = true } = {}) {
    if (push) history.pushState({ app: id }, "", location.href);
    listEl.hidden = true;
    detailEl.hidden = false;
    $("#back").hidden = false;
    $("#brand").hidden = true;
    detailEl.innerHTML = `<p class="state">Loading…</p>`;
    window.scrollTo(0, 0);
    try {
      detail = await call(`/phone-api/applications/${encodeURIComponent(id)}`);
      renderDetail();
    } catch (error) {
      if (error.code === "BAD_LINK") return noLink(error.message);
      detailEl.innerHTML = `<div class="state"><p>${esc(error.message)}</p></div>`;
    }
  }

  function closeDetail(viaHistory = true) {
    if (detailEl.hidden) return;
    detail = null;
    detailEl.hidden = true;
    listEl.hidden = false;
    $("#back").hidden = true;
    $("#brand").hidden = false;
    if (!viaHistory) return;
    loadList({ quiet: true });
  }

  /** Take the server's answer after an action, refresh both views. */
  function took(answer) {
    detail = answer;
    renderDetail();
    if (list) {
      const i = list.applications.findIndex((a) => a.id === answer.application.id);
      if (i >= 0) list.applications[i] = answer.application;
    }
    if (answer.warning) toast(answer.warning);
  }

  const timePicker = (id, value) =>
    `<input type="datetime-local" id="${id}" value="${esc(value)}" min="${esc(localInput(inMinutes(2)))}" max="${esc(maxInput())}" aria-label="Send time">`;

  function renderDetail() {
    const { application: a, resumes, statuses, canSend, gmail } = detail;
    const kind = kindOf(a);
    const blocks = [];

    // What happened
    let state = "";
    if (kind === "scheduled") state = `<p class="when soon">Sends ${esc(when(a.schedule.sendAt, { inSentence: true }))}</p>`;
    if (kind === "failed") state = `<p class="when failed">Didn't send${a.schedule.sendAt ? ` (was due ${esc(when(a.schedule.sendAt, { inSentence: true }))})` : ""}</p>
      ${a.schedule.error ? `<p class="error">${esc(a.schedule.error)}</p>` : ""}`;
    if (a.appliedAt) state = `<p class="when sent">Sent ${esc(when(a.appliedAt, { inSentence: true }))}</p>`;
    blocks.push(`<div class="head">
      <h1>${esc(a.job)}</h1>
      ${a.company ? `<p class="company-line">${esc(a.company)}</p>` : ""}
      <p class="pill">${esc(a.status)}</p>
      ${state}
      ${a.alreadyAppliedAt ? `<p class="badge warn">You already applied to this opening on ${esc(dayOnly(a.alreadyAppliedAt))}.</p>` : ""}
    </div>`);

    // Scheduled: move or cancel
    if (kind === "scheduled") {
      blocks.push(`<div class="card">
        <h2>Change the time</h2>
        <div class="inline">${timePicker("newTime", localInput(new Date(a.schedule.sendAt)))}<button class="btn primary" data-act="reschedule">Save</button></div>
        <button class="btn danger wide" data-act="cancel">Cancel sending</button>
      </div>`);
    }

    // Failed: fix Gmail, try again
    if (kind === "failed") {
      const gmailBad = !gmail.connected;
      blocks.push(`<div class="card">
        <h2>Fix it and try again</h2>
        ${gmailBad ? `<p class="muted">Your Gmail needs to be connected again before anything can be sent.</p>
          <button class="btn primary wide" data-act="gmail">Reconnect Gmail</button>
          <p class="muted small">Google opens in a new tab. Come back here when it says “Gmail connected”, then tap refresh.</p>`
          : `<p class="muted">Gmail is connected${gmail.email ? ` as ${esc(gmail.email)}` : ""}. Pick a time to send it again.</p>`}
        <div class="inline">${timePicker("retryTime", localInput(inMinutes(3)))}<button class="btn ${gmailBad ? "" : "primary"}" data-act="retry">Try again</button></div>
        ${gmailBad ? "" : `<button class="btn wide" data-act="gmail">Reconnect Gmail anyway</button>
          <p class="muted small">If it failed because of Gmail, reconnecting first usually fixes it.</p>`}
        <button class="btn wide" data-act="cancel">Forget this send</button>
      </div>`);
    }

    // Not sent yet: write, change, send, schedule
    if (kind === "draft") {
      if (!canSend) {
        blocks.push(`<div class="card"><h2>Send from your phone</h2>
          <p class="muted">To write, send or schedule this from your phone, turn on <b>Allow sending from phone</b> in ApplyFlow → Settings → Your phone on your computer.</p></div>`);
      } else {
        const resumeOptions = resumes.map((r) => `<option value="${esc(r.id)}"${r.id === a.resumeId ? " selected" : ""}>${esc(r.label)}</option>`).join("");
        if (!a.email) {
          blocks.push(`<div class="card"><h2>Write the email</h2>
            ${resumes.length ? `<label class="field">Resume<select id="resumePick"><option value="">Best match</option>${resumeOptions}</select></label>
            <button class="btn primary wide" data-act="draft">Write the email</button>`
            : `<p class="muted">Upload a resume in ApplyFlow on your computer first.</p>`}
          </div>`);
        } else {
          const needsTo = !a.email.to;
          blocks.push(`<div class="card">
            <h2>Send it</h2>
            ${needsTo ? `<p class="muted">The post has no email address. Add the recruiter's address to send it.</p>` : ""}
            <label class="field">Recruiter's email<div class="inline"><input type="email" id="toInput" value="${esc(a.email.to || "")}" placeholder="name@company.com" autocomplete="off" inputmode="email"><button class="btn" data-act="recipient">Save</button></div></label>
            <button class="btn primary wide" data-act="send" ${needsTo ? "disabled" : ""}>Send now</button>
            <div class="inline">${timePicker("draftTime", localInput(inMinutes(60)))}<button class="btn" data-act="schedule" ${needsTo ? "disabled" : ""}>Schedule</button></div>
          </div>
          <div class="card">
            <h2>Change the email</h2>
            <label class="field">What should change?<textarea id="wish" rows="2" maxlength="500" placeholder="For example: make it shorter, mention my internship"></textarea></label>
            <button class="btn wide" data-act="revise">Rewrite it</button>
            ${resumes.length > 1 ? `<label class="field">Resume<div class="inline"><select id="resumePick">${resumeOptions}</select><button class="btn" data-act="draft">Use this</button></div></label>` : ""}
          </div>`);
        }
      }
    }

    // The email itself
    if (a.email) {
      blocks.push(`<div class="card email">
        <h2>The email</h2>
        <dl>
          <dt>To</dt><dd>${esc(a.email.to || "No address yet")}</dd>
          ${a.email.cc?.length ? `<dt>CC</dt><dd>${esc(a.email.cc.join(", "))}</dd>` : ""}
          <dt>Subject</dt><dd>${esc(a.email.subject)}</dd>
          ${a.resume ? `<dt>Resume</dt><dd>${esc(a.resume)}</dd>` : ""}
        </dl>
        <div class="body">${esc(a.email.body)}</div>
        ${a.email.eligibility ? `<p class="badge warn">Check: ${esc(a.email.eligibility)}</p>` : ""}
      </div>`);
    }

    // Status
    const statusOptions = statuses.map((s) => `<option${s === a.status ? " selected" : ""}>${esc(s)}</option>`).join("");
    blocks.push(`<div class="card">
      <h2>Status</h2>
      ${kind === "scheduled" ? `<p class="muted">Cancel the scheduled email first to change the status.</p>`
        : `<div class="inline"><select id="statusPick" aria-label="Status">${statusOptions}</select><button class="btn" data-act="status">Save</button></div>
           <p class="muted small">Heard from the recruiter? Mark it Interview or Rejected so your numbers stay right.</p>`}
    </div>`);

    detailEl.innerHTML = blocks.join("");
  }

  const timeFrom = (id) => {
    const v = $(`#${id}`)?.value;
    return v ? new Date(v).toISOString() : null;
  };
  const appPath = (suffix = "") => `/phone-api/applications/${encodeURIComponent(detail.application.id)}${suffix}`;

  /** Send or schedule a draft, asking about duplicates and showing a changed email instead of sending it. */
  async function goOut(button, path, body, doneText) {
    const a = detail.application;
    const attempt = async (sendAgain) => {
      try {
        took(await call(appPath(path), { method: "POST", body: { ...body, code: a.code, sendAgain } }));
        toast(doneText);
      } catch (error) {
        if (error.code === "DUPLICATE" && !sendAgain) {
          const on = error.duplicates?.[0]?.appliedAt;
          if (await ask({ title: "Send it again?", text: `You already applied to this opening${on ? ` on ${dayOnly(on)}` : ""}.`, yes: "Send again" })) return attempt(true);
          return;
        }
        if (error.code === "STALE") {
          toast(error.message);
          return openDetail(a.id, { push: false });
        }
        throw error;
      }
    };
    return busy(button, "Working…", () => attempt(false));
  }

  async function act(name, button) {
    const a = detail.application;
    try {
      if (name === "cancel") {
        const scheduled = kindOf(a) === "scheduled";
        if (!(await ask({
          title: scheduled ? "Cancel this email?" : "Forget this send?",
          text: `${a.job}${a.company ? ` at ${a.company}` : ""}. The draft is kept, so you can schedule it again.`,
          yes: scheduled ? "Cancel sending" : "Forget it", danger: scheduled, no: scheduled ? "Keep it scheduled" : "Not now"
        }))) return;
        await busy(button, "Cancelling…", async () => {
          const answer = await call(appPath("/schedule"), { method: "DELETE" });
          took(answer);
          toast(answer.result === "cancelled" ? "Cancelled. The draft is kept."
            : answer.result === "already_sent" ? "Too late to cancel: it was just sent." : "This email wasn't scheduled any more.");
        });
      }
      if (name === "reschedule" || name === "retry") {
        const sendAt = timeFrom(name === "retry" ? "retryTime" : "newTime");
        if (!sendAt) return toast("Pick a date and time first.");
        await busy(button, "Saving…", async () => {
          took(await call(appPath("/reschedule"), { method: "POST", body: { sendAt } }));
          toast(`Scheduled for ${when(sendAt, { inSentence: true })}.`);
        });
      }
      if (name === "gmail") {
        await busy(button, "Opening Google…", async () => {
          const { link } = await call("/phone-api/gmail/link", { method: "POST" });
          window.open(link, "_blank", "noopener");
        });
      }
      if (name === "status") {
        const status = $("#statusPick").value;
        await busy(button, "Saving…", async () => {
          took(await call(appPath("/status"), { method: "PATCH", body: { status } }));
          toast(`Marked as ${status}.`);
        });
      }
      if (name === "draft") {
        const resumeId = $("#resumePick")?.value || null;
        await busy(button, "Writing… (up to a minute)", async () => {
          took(await call(appPath("/draft"), { method: "POST", body: { resumeId } }));
          toast("Email written. Check it below.");
        });
      }
      if (name === "revise") {
        const wish = $("#wish").value.trim();
        if (!wish) return toast("Write what you'd like to change.");
        await busy(button, "Rewriting… (up to a minute)", async () => {
          took(await call(appPath("/revise"), { method: "POST", body: { wish } }));
          toast("Rewritten. Check it below before sending.");
        });
      }
      if (name === "recipient") {
        const email = $("#toInput").value.trim();
        await busy(button, "Saving…", async () => {
          took(await call(appPath("/recipient"), { method: "POST", body: { email } }));
          toast("Address saved.");
        });
      }
      if (name === "send") {
        if (!(await ask({
          title: "Send this email now?",
          text: `To ${a.email.to}${a.email.cc?.length ? ` (CC ${a.email.cc.join(", ")})` : ""}, with your ${a.resume || "chosen"} resume, from your Gmail. Check the email below first: this can't be undone.`,
          yes: "Send now"
        }))) return;
        await goOut(button, "/send", {}, "Sent.");
      }
      if (name === "schedule") {
        const sendAt = timeFrom("draftTime");
        if (!sendAt) return toast("Pick a date and time first.");
        if (!(await ask({
          title: `Schedule for ${when(sendAt, { inSentence: true })}?`,
          text: `To ${a.email.to}, with your ${a.resume || "chosen"} resume. It goes out by itself at that time.`,
          yes: "Schedule"
        }))) return;
        await goOut(button, "/schedule", { sendAt }, `Scheduled for ${when(sendAt, { inSentence: true })}.`);
      }
    } catch (error) {
      toast(error.message);
    }
  }

  // ---------- Events ----------
  listEl.addEventListener("click", (e) => {
    const open = e.target.closest("[data-open]");
    if (open) return openDetail(open.dataset.open);
    const more = e.target.closest("[data-more]");
    if (more) { expanded[more.dataset.more] = true; return renderList(); }
    const chip = e.target.closest("[data-filter]");
    if (chip) { filter = chip.dataset.filter; renderList(); }
  });
  listEl.addEventListener("input", (e) => {
    if (e.target.id !== "search") return;
    search = e.target.value.trim().toLowerCase();
    const at = e.target.selectionStart;
    renderList();
    const box = $("#search");
    box.focus();
    box.setSelectionRange(at, at);
  });
  detailEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b && !b.disabled) act(b.dataset.act, b);
  });
  $("#back").addEventListener("click", () => history.back());
  window.addEventListener("popstate", () => closeDetail());
  $("#refresh").addEventListener("click", () => (detail ? openDetail(detail.application.id, { push: false }) : loadList()));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !key) return;
    if (detail) openDetail(detail.application.id, { push: false }); else loadList({ quiet: true });
  });
  setInterval(() => { if (!document.hidden && key && !detail) loadList({ quiet: true }); }, 60_000);

  if (!key) noLink(); else loadList();
})();
