"use strict";

/* ===================== helpers ===================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (name) => `<svg class="i"><use href="#i-${name}"/></svg>`;

const STATUS_LABEL = {
  success: "Success", failed: "Failed", running: "Running", cancelled: "Cancelled",
  timeout: "Timed out", interrupted: "Interrupted", queued: "Queued",
};
const FAILED = new Set(["failed", "timeout", "interrupted"]);
const badge = (status) => `<span class="badge s-${esc(status)}${status === "running" ? " running" : ""}">${esc(STATUS_LABEL[status] || status)}</span>`;
const SOURCE_LABEL = { webhook: "Webhook", manual: "Manual", rerun: "Rerun" };

let clockOffset = 0;
const now = () => Date.now() + clockOffset;

function fmtDur(ms) {
  if (ms == null || Number.isNaN(ms)) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function ago(iso) {
  if (!iso) return "—";
  const s = Math.round((now() - new Date(iso)) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

const fmtTime = (iso) => iso ? new Date(iso).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
}) : "—";

const runDuration = (run) => run.durationMs ?? (run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-Requested-With": "dashboard" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && !url.startsWith("/api/auth/") && url !== "/api/me/password") {
    goToLogin();
    throw new Error("Signed out");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "error" ? 7000 : 4000);
}

/* ===================== state ===================== */
const state = {
  data: null,
  route: { view: "overview", run: null, params: new URLSearchParams() },
  logs: new Map(),   // runId -> { lines, loaded, loading, dirty }
  views: new Set(),  // mounted LogViews
  filters: { q: "", project: "", target: "", status: "", limit: 30 },
  audit: [],
  connected: false,
  lastRefresh: 0,
  notify: localStorage.getItem("notify") === "1",
};

const runs = () => state.data?.history || [];
const targetById = (id) => state.data?.targets.find((t) => t.id === id);

/* ===================== data loading ===================== */
let refreshTimer = null;
let refreshing = null;

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await fetch("/api/status");
      if (res.status === 401) return goToLogin();
      if (!res.ok) throw new Error(res.statusText);
      state.data = await res.json();
      clockOffset = new Date(state.data.serverTime) - Date.now();
      state.lastRefresh = Date.now();
      updateAll();
    } catch {
      setConn(false);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 120);
}

/* ---------- live log buffers ---------- */
function ensureLog(id) {
  let entry = state.logs.get(id);
  if (!entry) {
    entry = { lines: [], loaded: false, loading: null, dirty: false };
    state.logs.set(id, entry);
  }
  if (!entry.loaded && !entry.loading) entry.loading = fetchLog(id, entry);
  return entry;
}

async function fetchLog(id, entry) {
  try {
    do {
      entry.dirty = false;
      const offset = entry.lines.length;
      const data = await api("GET", `/api/deploys/${id}?offset=${offset}`);
      const start = entry.lines.length;
      data.lines.forEach((line, i) => {
        if (offset + i >= entry.lines.length) entry.lines.push(line);
      });
      entry.loaded = true;
      notifyViews(id, start);
    } while (entry.dirty);
  } catch (err) {
    entry.error = err.message;
    notifyViews(id, 0, true);
  } finally {
    entry.loading = null;
  }
}

function onLogEvent({ id, from, lines }) {
  const entry = state.logs.get(id);
  if (!entry) return; // nobody is watching this run
  if (from > entry.lines.length) {
    // We missed lines: fetch from where we are.
    if (entry.loading) entry.dirty = true;
    else entry.loading = fetchLog(id, entry);
    return;
  }
  const start = entry.lines.length;
  const skip = start - from;
  if (skip < lines.length) entry.lines.push(...lines.slice(skip));
  notifyViews(id, start);
}

function notifyViews(id, start, full = false) {
  for (const view of state.views) {
    if (view.runId === id) full ? view.renderAll() : view.append(start);
  }
}

function releaseLog(id) {
  for (const view of state.views) if (view.runId === id) return;
  state.logs.delete(id);
}

/* ===================== log viewer ===================== */
const LINE_RE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (\[[\w:]+\]) ?(.*)$/;
const PREFIX_RE = /^(\[[\w:]+\]) ?(.*)$/;
const BAD_RE = /\b(error|fatal|failed|failure|exception|denied|aborting|aborted)\b/i;
const OK_RE = /\b(success|successful|successfully|completed|deployed|done)\b|✓|✔|✅/i;

function parseLine(raw) {
  let m = LINE_RE.exec(raw);
  if (m) return { ts: m[1], stream: m[2], text: m[3] };
  m = PREFIX_RE.exec(raw);
  if (m) return { ts: "", stream: m[1], text: m[2] };
  return { ts: "", stream: "", text: raw };
}

const logOpts = Object.assign({ ts: true, wrap: true, follow: true }, JSON.parse(localStorage.getItem("logOpts") || "{}"));
const saveLogOpts = () => localStorage.setItem("logOpts", JSON.stringify({ ts: logOpts.ts, wrap: logOpts.wrap }));

class LogView {
  constructor(container, runId, { fixedHeight = false } = {}) {
    this.runId = runId;
    this.query = "";
    this.follow = true;
    container.innerHTML = `
      <div class="term">
        <div class="term-bar">
          <input type="search" placeholder="Filter log…" aria-label="Filter log" />
          <span class="muted" data-count></span>
          <span class="spacer"></span>
          <label class="term-toggle"><input type="checkbox" data-opt="ts" ${logOpts.ts ? "checked" : ""}/>Time</label>
          <label class="term-toggle"><input type="checkbox" data-opt="wrap" ${logOpts.wrap ? "checked" : ""}/>Wrap</label>
          <label class="term-toggle"><input type="checkbox" data-opt="follow" checked/>Follow</label>
        </div>
        <div class="term-body${fixedHeight ? " fixed" : ""}" role="log" aria-live="off"></div>
      </div>`;
    this.root = container.firstElementChild;
    this.body = $(".term-body", this.root);
    this.count = $("[data-count]", this.root);
    this.followBox = $('[data-opt="follow"]', this.root);
    this.applyOpts();

    $("input[type=search]", this.root).addEventListener("input", (e) => {
      this.query = e.target.value.trim();
      this.renderAll();
    });
    $$("[data-opt]", this.root).forEach((box) => box.addEventListener("change", () => {
      const opt = box.dataset.opt;
      if (opt === "follow") {
        this.follow = box.checked;
        if (this.follow) this.scrollEnd();
      } else {
        logOpts[opt] = box.checked;
        saveLogOpts();
        for (const view of state.views) view.syncOpts();
      }
    }));
    this.body.addEventListener("scroll", () => {
      const atEnd = this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 24;
      if (atEnd !== this.follow) {
        this.follow = atEnd;
        this.followBox.checked = atEnd;
      }
    });

    state.views.add(this);
    const entry = ensureLog(runId);
    if (entry.loaded) this.renderAll();
    else this.body.innerHTML = `<div class="term-empty">Loading log…</div>`;
  }

  syncOpts() {
    $('[data-opt="ts"]', this.root).checked = logOpts.ts;
    $('[data-opt="wrap"]', this.root).checked = logOpts.wrap;
    this.applyOpts();
  }

  applyOpts() {
    this.body.classList.toggle("no-ts", !logOpts.ts);
    this.body.classList.toggle("wrap", logOpts.wrap);
  }

  destroy() {
    state.views.delete(this);
    releaseLog(this.runId);
  }

  lineHtml(raw, index) {
    const { ts, stream, text } = parseLine(raw);
    let cls = stream === "[deploy:err]" ? "err" : stream === "[system]" ? "sys" : "";
    if (stream === "[deploy:err]" && text.startsWith("▸ ")) cls = "cmd";
    else if (BAD_RE.test(text)) cls += " bad";
    else if (OK_RE.test(text)) cls += " ok";
    let html = esc(text) || " ";
    if (this.query) {
      const re = new RegExp(esc(this.query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      html = html.replace(re, (m) => `<mark>${m}</mark>`);
    }
    const time = ts ? new Date(ts).toLocaleTimeString(undefined, { hour12: false }) : "";
    return `<div class="ln ${cls}"><span class="ln-no">${index + 1}</span><span class="ln-ts">${time}</span><span class="ln-tx">${html}</span></div>`;
  }

  renderAll() {
    const entry = state.logs.get(this.runId);
    if (!entry) return;
    if (entry.error && !entry.lines.length) {
      this.body.innerHTML = `<div class="term-empty">Could not load log: ${esc(entry.error)}</div>`;
      return;
    }
    const q = this.query.toLowerCase();
    const parts = [];
    let shown = 0;
    entry.lines.forEach((line, i) => {
      if (q && !line.toLowerCase().includes(q)) return;
      parts.push(this.lineHtml(line, i));
      shown++;
    });
    this.body.innerHTML = parts.join("") || `<div class="term-empty">${q ? "No matching lines" : "No output yet"}</div>`;
    this.count.textContent = q ? `${shown} of ${entry.lines.length} lines` : `${entry.lines.length} lines`;
    this.rendered = entry.lines.length;
    if (this.follow) this.scrollEnd();
  }

  append(start) {
    const entry = state.logs.get(this.runId);
    if (!entry) return;
    if (this.query || this.rendered === undefined || start !== this.rendered || !this.body.querySelector(".ln")) {
      this.renderAll();
      return;
    }
    const html = entry.lines.slice(start).map((line, i) => this.lineHtml(line, start + i)).join("");
    this.body.insertAdjacentHTML("beforeend", html);
    this.rendered = entry.lines.length;
    this.count.textContent = `${entry.lines.length} lines`;
    if (this.follow) this.scrollEnd();
  }

  scrollEnd() {
    this.body.scrollTop = this.body.scrollHeight;
  }
}

/* ===================== shared fragments ===================== */
function prSummary(run) {
  const pr = run.pr;
  const title = pr?.title ? `${pr.id != null ? `#${esc(pr.id)} ` : ""}${esc(pr.title)}` : esc(run.trigger);
  const sub = [];
  sub.push(`<span class="source">${esc(SOURCE_LABEL[run.source] || run.source || "")}</span>`);
  if (pr?.sourceBranch || pr?.destBranch) {
    sub.push(`<span class="chip">${icon("branch")}${esc(pr.sourceBranch || "?")} → ${esc(pr.destBranch || "?")}</span>`);
  }
  if (pr?.author || run.requestedBy) sub.push(`<span>${esc(pr?.author || run.requestedBy)}</span>`);
  if (run.source === "rerun" && run.rerunOf) sub.push(`<span class="faint">of #${esc(run.rerunOf)}</span>`);
  return { title, sub: sub.join("") };
}

function runsTable(list, { compact = false } = {}) {
  if (!list.length) return `<div class="empty">No deployments yet.</div>`;
  const rows = list.map((run) => {
    const { title, sub } = prSummary(run);
    const dur = run.status === "running"
      ? `<span data-elapsed="${esc(run.startedAt)}">${fmtDur(now() - new Date(run.startedAt))}</span>`
      : fmtDur(runDuration(run));
    const selected = state.route.run === run.id ? " selected" : "";
    return `<tr class="clickable${selected}" data-run="${run.id}">
      <td>${badge(run.status)}</td>
      <td><div class="cell-main ellipsis" title="${esc(run.trigger)}">${title}</div><div class="cell-sub">${sub}</div></td>
      <td class="nowrap">${envLabel(run)}</td>
      <td class="nowrap" title="${esc(fmtTime(run.startedAt))}"><span data-ago="${esc(run.startedAt)}">${ago(run.startedAt)}</span></td>
      <td class="nowrap num">${dur}</td>
      ${compact ? "" : `<td class="mono faint nowrap">#${run.id}</td>`}
      <td><div class="row-actions">
        ${run.status === "running"
          ? `<button class="icon-btn danger" data-action="cancel" data-id="${run.id}" title="Cancel deploy" aria-label="Cancel deploy">${icon("stop")}</button>`
          : `<button class="icon-btn" data-action="rerun" data-id="${run.id}" title="Rerun" aria-label="Rerun">${icon("rerun")}</button>`}
        <a class="icon-btn" href="/api/deploys/${run.id}/log" title="Download log" aria-label="Download log" data-stop>${icon("download")}</a>
      </div></td>
    </tr>`;
  }).join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>Deployment</th><th>Environment</th><th>Started</th><th>Duration</th>${compact ? "" : "<th>Run</th>"}<th></th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function queueItems(jobs, { actions = true } = {}) {
  if (!jobs.length) return `<div class="empty">Queue is empty.</div>`;
  return `<ul class="queue-list">${jobs.map((job) => {
    const target = targetById(job.targetId);
    const { title, sub } = prSummary(job);
    return `<li class="queue-item">
      <span class="queue-pos">${job.position}</span>
      <div style="min-width:0">
        <div class="cell-main ellipsis">${title}</div>
        <div class="cell-sub">${envLabel({ targetId: job.targetId })}${target ? serverChip(target.serverId) : ""}${sub}<span class="faint" data-ago="${esc(job.queuedAt)}">${ago(job.queuedAt)}</span></div>
      </div>
      ${actions ? `<div class="row-actions">
        ${job.position > 1 ? `<button class="icon-btn" data-action="prioritize" data-id="${esc(job.id)}" title="Move to front" aria-label="Move to front">${icon("up")}</button>` : ""}
        <button class="icon-btn danger" data-action="dequeue" data-id="${esc(job.id)}" title="Remove from queue" aria-label="Remove from queue">${icon("x")}</button>
      </div>` : ""}
    </li>`;
  }).join("")}</ul>`;
}

// Median duration of the last successful deploys of a target, for the progress bar.
function expectedDuration(targetId) {
  const durations = runs()
    .filter((r) => r.status === "success" && r.targetId === targetId)
    .slice(0, 10)
    .map(runDuration)
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
  if (!durations.length) return null;
  return durations[Math.floor(durations.length / 2)];
}

/* ===================== views ===================== */
const views = {};

views.overview = {
  title: "Overview",
  sub: () => "Live state of the deploy pipeline",
  mount(el) {
    el.innerHTML = `
      <div class="kpis" id="kpis"></div>
      <section class="card section">
        <div class="card-head"><h2>This server</h2><span><a class="small" href="#/servers">All servers</a> · <a class="small" href="#/server">Monitor</a></span></div>
        <div class="card-body"><div class="sys-tiles" id="ov-sys"><span class="muted small">Loading server stats…</span></div></div>
      </section>
      <div class="grid cols-2 section">
        <section class="card">
          <div class="card-head"><h2>Now deploying</h2><span class="muted small" id="now-count"></span></div>
          <div class="card-body" id="now"></div>
        </section>
        <section class="card">
          <div class="card-head"><h2>Up next</h2><a class="small" href="#/queue">Manage queue</a></div>
          <div class="card-body flush" id="ov-queue"></div>
        </section>
      </div>
      <section class="card section">
        <div class="card-head"><h2>Last 40 deploys</h2><span class="muted small">oldest → newest</span></div>
        <div class="card-body"><div class="strip" id="strip"></div></div>
      </section>
      <section class="card">
        <div class="card-head"><h2>Recent deployments</h2><a class="small" href="#/deployments">All deployments</a></div>
        <div class="card-body flush" id="ov-recent"></div>
      </section>`;
    this.updateSystem();
    loadSystem(true);
  },
  update() {
    const d = state.data;
    const all = runs();
    const finished = all.filter((r) => r.status !== "running" && r.status !== "cancelled").slice(0, 30);
    const okCount = finished.filter((r) => r.status === "success").length;
    const rate = finished.length ? Math.round((okCount / finished.length) * 100) : null;
    const typical = (() => {
      const ds = all.filter((r) => r.status === "success").slice(0, 20).map(runDuration).filter(Boolean).sort((a, b) => a - b);
      return ds.length ? ds[Math.floor(ds.length / 2)] : null;
    })();
    const today = new Date(now()).toDateString();
    const todayCount = all.filter((r) => new Date(r.startedAt).toDateString() === today).length;
    const weekFails = all.filter((r) => FAILED.has(r.status) && now() - new Date(r.startedAt) < 7 * 86400e3).length;
    const last = all.find((r) => r.status !== "running");

    $("#kpis").innerHTML = [
      kpi("Pipeline", d.deploying ? (d.running.length > 1 ? `Deploying ×${d.running.length}` : "Deploying") : d.paused ? "Paused" : "Idle",
        d.deploying ? d.running.map((r) => esc(r.targetName)).join(", ") : last ? `last deploy <span data-ago="${esc(last.startedAt)}">${ago(last.startedAt)}</span>` : "no deploys yet"),
      kpi("Queued", d.queue.length, d.queue.length ? `next: ${esc(targetById(d.queue[0].targetId)?.name || d.queue[0].targetId)}` : "nothing waiting"),
      kpi("Success rate", rate == null ? "—" : `${rate}%`, finished.length ? `last ${finished.length} deploys` : "no finished deploys"),
      kpi("Typical duration", typical ? fmtDur(typical) : "—", "median of successful deploys"),
      kpi("Today", todayCount, `${weekFails} failed in the last 7 days`),
    ].join("");

    this.renderNow();
    $("#ov-queue").innerHTML = queueItems(d.queue.slice(0, 6));
    $("#strip").innerHTML = all.slice(0, 40).reverse().map((r) =>
      `<a href="${runHref(r.id)}" class="s-${esc(r.status)}" title="#${r.id} · ${esc(STATUS_LABEL[r.status] || r.status)} · ${esc(r.targetName)} · ${esc(r.trigger)} · ${esc(fmtTime(r.startedAt))}" aria-label="Run ${r.id}: ${esc(r.status)}"></a>`).join("")
      || `<span class="muted small">No deploys yet.</span>`;
    $("#ov-recent").innerHTML = runsTable(all.slice(0, 8), { compact: true });
  },
  updateSystem() {
    if (sys.data) $("#ov-sys").innerHTML = sysTiles(sys.data);
  },
  renderNow() {
    const el = $("#now");
    const running = state.data.running || [];
    const key = running.map((r) => r.id).join(",");
    $("#now-count").textContent = running.length > 1 ? `${running.length} in parallel` : "";
    if (el.dataset.runs !== key) {
      this.unmount();
      el.dataset.runs = key;
      if (!running.length) {
        el.innerHTML = state.data.paused
          ? `<div class="idle-state"><strong>Queue paused</strong><span>${state.data.queue.length} deploy(s) waiting. Resume the queue to continue.</span></div>`
          : `<div class="idle-state"><strong>Nothing deploying</strong><span>Merges are queued and deployed one at a time per server.</span></div>`;
        return;
      }
      el.innerHTML = running.map((run) => {
        const { title, sub } = prSummary(run);
        return `<div class="now" data-now="${run.id}">
          <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
            <div style="min-width:0">
              <a class="now-title" href="${runHref(run.id)}">${title}</a>
              <div class="now-meta">
                ${envLabel(run)}${serverChip(run.serverId)}${sub}
                <span class="num">elapsed <strong data-elapsed="${esc(run.startedAt)}">${fmtDur(now() - new Date(run.startedAt))}</strong></span>
                <span data-expected></span>
              </div>
            </div>
            <button class="btn sm danger" data-action="cancel" data-id="${run.id}">${icon("stop")}Cancel</button>
          </div>
          <div class="progress"><span></span></div>
          <div data-log></div>
        </div>`;
      }).join('<hr class="sep">');
      this.logs = running.map((run) => new LogView($(`[data-now="${run.id}"] [data-log]`, el), run.id, { fixedHeight: true }));
    }
    for (const run of running) {
      const box = $(`[data-now="${run.id}"]`, el);
      if (!box) continue;
      const expected = expectedDuration(run.targetId);
      const bar = $(".progress", box);
      bar.classList.toggle("indeterminate", !expected);
      bar.dataset.start = run.startedAt;
      bar.dataset.expected = expected || "";
      $("[data-expected]", box).textContent = expected ? `usually ~${fmtDur(expected)}` : "";
    }
    tickProgress();
  },
  unmount() {
    (this.logs || []).forEach((l) => l.destroy());
    this.logs = [];
  },
};

function kpi(label, value, sub) {
  return `<div class="kpi"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${esc(value)}</div><div class="kpi-sub ellipsis">${sub}</div></div>`;
}

views.deployments = {
  title: "Deployments",
  sub: () => `${runs().length} runs kept · history limit ${state.data.settings.historyLimit}`,
  mount(el) {
    this.lastOptions = null;
    const f = state.filters;
    el.innerHTML = `
      <div class="toolbar">
        <input type="search" id="f-q" placeholder="Search PR, branch, author, trigger…" value="${esc(f.q)}" aria-label="Search deployments" />
        <select id="f-project" aria-label="Filter by project"></select>
        <select id="f-target" aria-label="Filter by environment"></select>
        <select id="f-status" aria-label="Filter by status">
          <option value="">All statuses</option>
          ${Object.entries(STATUS_LABEL).filter(([k]) => k !== "queued").map(([k, v]) => `<option value="${k}" ${f.status === k ? "selected" : ""}>${v}</option>`).join("")}
        </select>
        <span class="spacer"></span>
        <span class="muted small" id="f-count"></span>
      </div>
      <section class="card"><div class="card-body flush" id="runs"></div></section>
      <div style="text-align:center;margin-top:14px"><button class="btn" id="more" hidden>Show more</button></div>`;
    $("#f-q").addEventListener("input", (e) => { f.q = e.target.value; f.limit = 30; this.update(); });
    $("#f-target").addEventListener("change", (e) => { f.target = e.target.value; f.limit = 30; this.update(); });
    $("#f-project").addEventListener("change", (e) => { f.project = e.target.value; f.target = ""; this.lastOptions = null; f.limit = 30; this.update(); });
    $("#f-status").addEventListener("change", (e) => { f.status = e.target.value; f.limit = 30; this.update(); });
    $("#more").addEventListener("click", () => { f.limit += 30; this.update(); });
  },
  update() {
    const f = state.filters;
    const projectOf = (r) => r.projectId ?? targetById(r.targetId)?.projectId;
    const pOptions = `<option value="">All projects</option>` +
      state.data.projects.map((p) => `<option value="${esc(p.id)}" ${f.project === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("");
    if (this.lastPOptions !== pOptions) { $("#f-project").innerHTML = pOptions; this.lastPOptions = pOptions; }
    let names = [...new Map(runs().map((r) => [r.targetId, r.targetName])).entries()];
    for (const t of state.data.targets) if (!names.some(([id]) => id === t.id)) names.push([t.id, t.name]);
    if (f.project) names = names.filter(([id]) => (targetById(id)?.projectId ?? runs().find((r) => r.targetId === id)?.projectId) === f.project);
    const options = `<option value="">All environments</option>` +
      names.map(([id, name]) => `<option value="${esc(id)}" ${f.target === id ? "selected" : ""}>${esc(name)}</option>`).join("");
    if (this.lastOptions !== options) {
      $("#f-target").innerHTML = options;
      this.lastOptions = options;
    }

    const q = f.q.trim().toLowerCase();
    const list = runs().filter((r) => {
      if (f.project && projectOf(r) !== f.project) return false;
      if (f.target && r.targetId !== f.target) return false;
      if (f.status && r.status !== f.status) return false;
      if (!q) return true;
      const hay = [r.id, r.trigger, r.targetName, r.projectName, r.serverName, r.requestedBy, r.pr?.id, r.pr?.title, r.pr?.author, r.pr?.sourceBranch, r.pr?.destBranch].join(" ").toLowerCase();
      return hay.includes(q);
    });
    $("#runs").innerHTML = runsTable(list.slice(0, f.limit));
    $("#f-count").textContent = `${list.length} of ${runs().length}`;
    $("#more").hidden = list.length <= f.limit;
  },
};

views.queue = {
  title: "Queue",
  sub: () => `${state.data.queue.length} waiting · one deploy per server at a time, oldest first, up to ${state.data.settings.maxParallel} servers in parallel`,
  mount(el) {
    el.innerHTML = `
      <section class="card section">
        <div class="card-head"><h2>Running</h2></div>
        <div class="card-body flush" id="q-running"></div>
      </section>
      <section class="card">
        <div class="card-head"><h2>Waiting</h2><span class="muted small" id="q-note"></span></div>
        <div class="card-body flush" id="q-list"></div>
      </section>`;
  },
  update() {
    const d = state.data;
    $("#q-running").innerHTML = d.running.length ? runsTable(d.running, { compact: true }) : `<div class="empty">Nothing running.</div>`;
    $("#q-list").innerHTML = queueItems(d.queue);
    $("#q-note").textContent = d.paused ? "Queue paused: nothing new will start" : d.queue.length ? "Each starts when its server is free" : "";
  },
};

views.activity = {
  title: "Activity",
  sub: () => "Actions taken from this dashboard",
  mount(el) {
    el.innerHTML = `<section class="card"><div class="card-body flush" id="audit"><div class="empty">Loading…</div></div></section>`;
    this.load();
  },
  async load() {
    try {
      state.audit = await api("GET", "/api/audit");
      this.update();
    } catch (err) {
      $("#audit").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  },
  update() {
    const el = $("#audit");
    if (!el) return;
    el.innerHTML = state.audit.length ? `<div class="table-wrap"><table>
      <thead><tr><th>When</th><th>User</th><th>Action</th><th>Details</th></tr></thead>
      <tbody>${state.audit.map((a) => `<tr>
        <td class="nowrap" title="${esc(fmtTime(a.at))}"><span data-ago="${esc(a.at)}">${ago(a.at)}</span></td>
        <td>${esc(a.user)}</td><td><strong>${esc(a.action)}</strong></td><td class="muted">${esc(a.detail)}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="empty">No dashboard actions yet.</div>`;
  },
  onState() { this.load(); },
};

views.settings = {
  title: "Settings",
  sub: () => "Queue, retention and dashboard preferences",
  mount(el) {
    const origin = location.origin;
    el.innerHTML = `
      <div class="settings">
        <section class="card">
          <div class="card-head"><h2>Pipeline</h2></div>
          <div class="setting">
            <div><div class="setting-title">Pause queue</div><div class="setting-desc">Webhooks are still accepted and queued, but no deploy starts until you resume.</div></div>
            <label class="switch"><input type="checkbox" id="s-paused" /><span class="track"></span></label>
          </div>
          <div class="setting">
            <div><div class="setting-title">Parallel deploys</div><div class="setting-desc">How many servers may deploy at the same time. Each server always runs one deploy at a time.</div></div>
            <form id="s-par-form" style="display:flex;gap:8px"><input type="number" id="s-par" min="1" max="10" style="width:90px" aria-label="Parallel deploys" /><button class="btn" type="submit">Save</button></form>
          </div>
          <div class="setting">
            <div><div class="setting-title">History limit</div><div class="setting-desc">How many past deploys (and their logs) to keep. Older runs are deleted.</div></div>
            <form id="s-limit-form" style="display:flex;gap:8px"><input type="number" id="s-limit" min="5" max="1000" style="width:90px" aria-label="History limit" /><button class="btn" type="submit">Save</button></form>
          </div>
        </section>
        <section class="card">
          <div class="card-head"><h2>Notifications</h2><a class="small" href="#/notifications">Manage channels</a></div>
          <div class="setting">
            <div><div class="setting-title">Dashboard URL</div><div class="setting-desc">Used for links in Telegram, Discord and webhook messages.</div></div>
            <form id="s-url-form" style="display:flex;gap:8px;flex-wrap:wrap"><input type="text" id="s-url" placeholder="http://192.168.100.21:4000" aria-label="Dashboard URL" />
              <button class="btn ghost" type="button" id="s-url-detect">Use this address</button><button class="btn" type="submit">Save</button></form>
          </div>
          <div class="setting">
            <div><div class="setting-title">Server alert thresholds</div><div class="setting-desc">Alert when CPU stays above this for 5 min, RAM for 1 min, or a disk passes it. At most one alert per hour per metric. 0 = off.</div></div>
            <form id="s-alert-form" class="thresholds">
              <label>CPU <input type="number" id="s-a-cpu" min="0" max="100" />%</label>
              <label>RAM <input type="number" id="s-a-mem" min="0" max="100" />%</label>
              <label>Disk <input type="number" id="s-a-disk" min="0" max="100" />%</label>
              <button class="btn" type="submit">Save</button>
            </form>
          </div>
        </section>
        <section class="card">
          <div class="card-head"><h2>This browser</h2></div>
          <div class="setting">
            <div><div class="setting-title">Desktop notifications</div><div class="setting-desc">Notify when a deploy finishes while this tab is in the background.</div></div>
            <label class="switch"><input type="checkbox" id="s-notify" ${state.notify ? "checked" : ""} /><span class="track"></span></label>
          </div>
          <div class="setting">
            <div><div class="setting-title">Theme</div><div class="setting-desc">Auto follows your system setting. The sun/moon button in the top bar switches quickly.</div></div>
            <select id="s-theme" aria-label="Theme">
              ${["auto", "dark", "light"].map((t) => `<option value="${t}" ${document.documentElement.dataset.theme === t ? "selected" : ""}>${t[0].toUpperCase() + t.slice(1)}</option>`).join("")}
            </select>
          </div>
        </section>
        <section class="card">
          <div class="card-head"><h2>Endpoints</h2></div>
          <div class="card-body" style="display:grid;gap:12px">
            <div><div class="setting-title small">Bitbucket webhook (event: Pull request → Merged)</div>
              <div class="code-line">POST ${esc(origin)}/webhook/bitbucket?token=&lt;WEBHOOK_SECRET&gt;</div></div>
            <div><div class="setting-title small">Event stream (Chrome extension)</div>
              <div class="code-line">GET ${esc(origin)}/api/events?token=&lt;EVENTS_TOKEN&gt;</div>
              <div class="muted small" id="s-events"></div></div>
            <div><div class="setting-title small">Health check</div><div class="code-line">GET ${esc(origin)}/health</div></div>
            <div class="muted small" id="s-server"></div>
          </div>
        </section>
      </div>`;

    $("#s-paused").addEventListener("change", (e) => setPaused(e.target.checked));
    $("#s-limit-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("PUT", "/api/settings", { historyLimit: Number($("#s-limit").value) });
        toast("History limit saved", "success");
        refresh();
      } catch (err) { toast(err.message, "error"); }
    });
    $("#s-notify").addEventListener("change", async (e) => {
      if (e.target.checked && "Notification" in window && Notification.permission !== "granted") {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") { e.target.checked = false; toast("Notifications blocked by the browser", "error"); return; }
      }
      state.notify = e.target.checked;
      localStorage.setItem("notify", state.notify ? "1" : "0");
    });
    $("#s-theme").addEventListener("change", (e) => setTheme(e.target.value));
    $("#s-url-form").addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings({ publicUrl: $("#s-url").value }, "Dashboard URL saved");
    });
    $("#s-url-detect").addEventListener("click", () => { $("#s-url").value = location.origin; });
    $("#s-par-form").addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings({ maxParallel: Number($("#s-par").value) }, "Parallel deploys saved");
    });
    $("#s-alert-form").addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings({ alertCpu: Number($("#s-a-cpu").value), alertMem: Number($("#s-a-mem").value), alertDisk: Number($("#s-a-disk").value) }, "Alert thresholds saved");
    });
  },
  update() {
    const d = state.data;
    $("#s-paused").checked = d.paused;
    if (document.activeElement !== $("#s-limit")) $("#s-limit").value = d.settings.historyLimit;
    if (document.activeElement !== $("#s-par")) $("#s-par").value = d.settings.maxParallel;
    const form = $("#s-alert-form");
    if (!form.contains(document.activeElement)) {
      $("#s-a-cpu").value = d.settings.alertCpu;
      $("#s-a-mem").value = d.settings.alertMem;
      $("#s-a-disk").value = d.settings.alertDisk;
    }
    if (document.activeElement !== $("#s-url")) $("#s-url").value = d.settings.publicUrl || "";
    $("#s-events").textContent = d.eventsTokenSet ? "EVENTS_TOKEN is set." : "EVENTS_TOKEN is not set in .env — the extension cannot connect.";
    $("#s-server").textContent = `Server up since ${fmtTime(d.startedAt)} · signed in as ${d.user?.username || "—"} (${d.user?.role || "—"})`;
  },
};

/* ===================== server stats ===================== */
const sys = { data: null, last: 0, loading: false };
const SYS_POLL_MS = 5000;
const CHART_WINDOW_MS = 10 * 60 * 1000;

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

// Usage levels: under 70% normal, 70–89% high, 90%+ critical.
const level = (pct) => (pct >= 90 ? "crit" : pct >= 70 ? "warn" : "ok");
const LEVEL_LABEL = { warn: "High", crit: "Critical" };
const levelTag = (lvl) => LEVEL_LABEL[lvl] ? `<span class="lvl lvl-${lvl}">${icon("alert")}${LEVEL_LABEL[lvl]}</span>` : "";

function meterBar(pct, lvl, label) {
  const v = Math.min(100, Math.max(0, pct || 0));
  return `<div class="meter m-${lvl}" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(v)}"><span style="width:${v.toFixed(1)}%"></span></div>`;
}

async function loadSystem(force = false) {
  if (sys.loading || (!force && Date.now() - sys.last < SYS_POLL_MS)) return;
  sys.loading = true;
  try {
    sys.data = await api("GET", "/api/system");
    sys.last = Date.now();
    views[mounted]?.updateSystem?.();
    updateServerNav();
  } catch { /* keep last data */ } finally {
    sys.loading = false;
  }
}

function worstDisk(s) {
  return s.disks.reduce((worst, d) => (!worst || d.usedPct > worst.usedPct ? d : worst), null);
}

function updateServerNav() {
  const s = sys.data;
  const el = $("#nav-server");
  if (!s || !el) return;
  const disk = worstDisk(s);
  const levels = [level(s.cpu ?? 0), level(s.memory.usedPct), level(disk?.usedPct ?? 0)];
  const worst = levels.includes("crit") ? "crit" : levels.includes("warn") ? "warn" : "ok";
  el.hidden = worst === "ok";
  el.textContent = "!";
  el.title = worst === "crit" ? "Server usage critical" : "Server usage high";
}

function sparkline(points, key, lvl) {
  const cutoff = (points.at(-1)?.t ?? 0) - CHART_WINDOW_MS;
  const pts = points.filter((p) => p.t >= cutoff && p[key] != null);
  if (pts.length < 2) return "";
  const W = 200, H = 36;
  const t0 = pts[0].t, t1 = pts.at(-1).t || t0 + 1;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * W;
  const y = (v) => H - 2 - (v / 100) * (H - 4);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)}`).join("");
  return `<svg class="spark m-${lvl}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <path class="area" d="${line}L${W},${H}L0,${H}Z"/><path d="${line}"/></svg>`;
}

function sysTiles(s, { sparks = true } = {}) {
  const cpuLvl = level(s.cpu ?? 0);
  const memLvl = level(s.memory.usedPct);
  const disk = worstDisk(s);
  const diskLvl = level(disk?.usedPct ?? 0);
  const tile = (label, lvl, value, extra, meter, sub, spark) => `
    <div class="sys-tile">
      <div class="sys-top"><span class="kpi-label">${label}</span>${levelTag(lvl)}</div>
      <div class="sys-value num">${value}${extra ? `<small>${extra}</small>` : ""}</div>
      ${meter}
      <div class="kpi-sub ellipsis">${sub}</div>
      ${sparks ? spark : ""}
    </div>`;
  return [
    tile("CPU", cpuLvl, s.cpu == null ? "—" : `${Math.round(s.cpu)}%`, `${s.cores} cores`,
      meterBar(s.cpu, cpuLvl, "CPU usage"),
      `Load ${s.loadavg.map((v) => v.toFixed(2)).join(" · ")} (1 · 5 · 15 min)`,
      sparkline(s.history, "cpu", cpuLvl)),
    tile("Memory", memLvl, `${Math.round(s.memory.usedPct)}%`, `${fmtBytes(s.memory.used)} / ${fmtBytes(s.memory.total)}`,
      meterBar(s.memory.usedPct, memLvl, "Memory usage"),
      `${fmtBytes(s.memory.available)} available${s.memory.swapTotal ? ` · swap ${fmtBytes(s.memory.swapUsed)} / ${fmtBytes(s.memory.swapTotal)}` : ""}`,
      sparkline(s.history, "mem", memLvl)),
    disk
      ? tile(`Disk <span class="mono" style="text-transform:none;letter-spacing:0">${esc(disk.mountPoint)}</span>`, diskLvl,
        `${Math.round(disk.usedPct)}%`, `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}`,
        meterBar(disk.usedPct, diskLvl, `Disk usage ${disk.mountPoint}`),
        `${fmtBytes(disk.free)} free${s.disks.length > 1 ? ` · fullest of ${s.disks.length} disks` : ""}`,
        "")
      : tile("Disk", "ok", "—", "", "", "No disk data", ""),
  ].join("");
}

// Line chart of one metric (0–100%) over the last 10 minutes, with deploys shaded.
function lineChart(el, points, key, label) {
  const W = Math.max(320, el.clientWidth || 600);
  const H = el.clientHeight || 210;
  const pad = { l: 38, r: 10, t: 10, b: 24 };
  const pts = points.filter((p) => p[key] != null);
  if (pts.length < 2) {
    el.innerHTML = `<div class="chart-empty">Collecting samples…</div>`;
    return;
  }
  const t1 = pts.at(-1).t;
  const t0 = t1 - CHART_WINDOW_MS;
  const shown = pts.filter((p) => p.t >= t0);
  const x = (t) => pad.l + ((t - t0) / CHART_WINDOW_MS) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - v / 100) * (H - pad.t - pad.b);

  const bands = runs()
    .map((r) => ({ run: r, s: Date.parse(r.startedAt), e: r.finishedAt ? Date.parse(r.finishedAt) : t1 }))
    .filter((b) => b.e >= t0 && b.s <= t1);

  const grid = [0, 25, 50, 75, 100].map((v) =>
    `<line class="gridline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
     <text class="axis-label" x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`).join("");
  const ticks = [10, 8, 6, 4, 2, 0].map((m) =>
    `<text class="axis-label" x="${x(t1 - m * 60000)}" y="${H - 6}" text-anchor="${m === 10 ? "start" : m === 0 ? "end" : "middle"}">${m ? `-${m}m` : "now"}</text>`).join("");
  const bandSvg = bands.map((b) => {
    const bx = x(Math.max(b.s, t0));
    const bw = Math.max(2, x(Math.min(b.e, t1)) - bx);
    return `<rect class="band" x="${bx}" y="${pad.t}" width="${bw}" height="${H - pad.t - pad.b}"/>
      <line class="band-edge" x1="${bx}" x2="${bx}" y1="${pad.t}" y2="${H - pad.b}"/>`;
  }).join("");
  const line = shown.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)}`).join("");
  const area = `${line}L${x(shown.at(-1).t).toFixed(1)},${y(0)}L${x(shown[0].t).toFixed(1)},${y(0)}Z`;

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} over the last 10 minutes, now ${Math.round(shown.at(-1)[key])}%">
      ${grid}${bandSvg}
      <path class="area" d="${area}"/><path class="line" d="${line}"/>
      ${ticks}
      <g class="hover" visibility="hidden"><line class="cross" y1="${pad.t}" y2="${H - pad.b}"/><circle class="dot" r="4.5"/></g>
      <rect class="hit" x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent"/>
    </svg>
    <div class="chart-tip" hidden></div>`;

  const svg = el.querySelector("svg");
  const hover = svg.querySelector(".hover");
  const tip = el.querySelector(".chart-tip");
  const hit = svg.querySelector(".hit");
  const show = (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * W;
    const t = t0 + ((px - pad.l) / (W - pad.l - pad.r)) * CHART_WINDOW_MS;
    let best = shown[0];
    for (const p of shown) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    const cx = x(best.t), cy = y(best[key]);
    hover.setAttribute("visibility", "visible");
    hover.querySelector(".cross").setAttribute("x1", cx);
    hover.querySelector(".cross").setAttribute("x2", cx);
    hover.querySelector(".dot").setAttribute("cx", cx);
    hover.querySelector(".dot").setAttribute("cy", cy);
    const deploy = bands.find((b) => best.t >= b.s && best.t <= b.e);
    tip.innerHTML = `<div class="muted">${new Date(best.t).toLocaleTimeString(undefined, { hour12: false })}</div>
      <div>${esc(label)} <strong>${best[key].toFixed(1)}%</strong></div>
      ${deploy ? `<div class="small" style="margin-top:3px"><span class="legend-swatch"></span>Deploying ${esc(deploy.run.targetName)} #${deploy.run.id}</div>` : ""}`;
    tip.hidden = false;
    const left = (cx / W) * rect.width;
    tip.style.left = `${Math.min(rect.width - tip.offsetWidth - 4, Math.max(4, left + 12))}px`;
    tip.style.top = `${Math.max(0, (cy / H) * rect.height - tip.offsetHeight - 10)}px`;
  };
  hit.addEventListener("mousemove", show);
  hit.addEventListener("mouseleave", () => { hover.setAttribute("visibility", "hidden"); tip.hidden = true; });
}

views.server = {
  title: "Monitor",
  sub: () => sys.data ? `${sys.data.hostname} · up ${fmtUptime(sys.data.uptime)} · refreshes every 5s` : "Loading server stats…",
  mount(el) {
    el.innerHTML = `
      <div class="sys-tiles section" id="sv-tiles"></div>
      <div class="grid cols-2-eq section">
        <section class="card"><div class="card-head"><h2>CPU usage</h2><span class="muted small"><span class="legend-swatch"></span>deploy running · last 10 min</span></div>
          <div class="card-body"><div class="chart" id="ch-cpu"></div></div></section>
        <section class="card"><div class="card-head"><h2>Memory usage</h2><span class="muted small"><span class="legend-swatch"></span>deploy running · last 10 min</span></div>
          <div class="card-body"><div class="chart" id="ch-mem"></div></div></section>
      </div>
      <div class="grid cols-2-eq">
        <section class="card"><div class="card-head"><h2>Disks</h2><span class="muted small">filesystems holding / and deploy scripts</span></div>
          <div class="card-body flush" id="sv-disks"></div></section>
        <section class="card"><div class="card-head"><h2>Details</h2></div>
          <div class="card-body flush"><dl class="kv" style="padding:14px 18px" id="sv-info"></dl></div></section>
      </div>`;
    this.updateSystem();
    loadSystem(true);
  },
  update() {},
  updateSystem() {
    const s = sys.data;
    if (!s) {
      $("#sv-tiles").innerHTML = `<div class="sys-tile"><span class="muted">Loading…</span></div>`;
      return;
    }
    $("#page-sub").textContent = this.sub();
    $("#sv-tiles").innerHTML = sysTiles(s, { sparks: false });
    lineChart($("#ch-cpu"), s.history, "cpu", "CPU");
    lineChart($("#ch-mem"), s.history, "mem", "Memory");
    $("#sv-disks").innerHTML = s.disks.length ? `<ul class="meter-list">${s.disks.map((d) => {
      const lvl = level(d.usedPct);
      return `<li class="meter-row">
        <div style="min-width:0"><div class="mono ellipsis"><strong>${esc(d.mountPoint)}</strong> ${levelTag(lvl)}</div>
          <div class="muted small ellipsis" title="${esc(d.usedBy.join(", "))}">${esc(d.device)} · ${esc(d.type)}${d.usedBy.length ? ` · ${d.usedBy.length} path(s)` : ""}</div></div>
        ${meterBar(d.usedPct, lvl, `Disk usage ${d.mountPoint}`)}
        <div class="meter-fig"><strong>${Math.round(d.usedPct)}%</strong> <span class="muted">· ${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</span>
          ${can("admin") ? `<a class="small" href="#/servers?disk=local&amp;path=${encodeURIComponent(d.mountPoint)}" style="margin-left:8px">Free up space</a>` : ""}</div>
      </li>`;
    }).join("")}</ul>` : `<div class="empty">No disk data.</div>`;
    const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
    $("#sv-info").innerHTML = [
      row("Hostname", `<span class="mono">${esc(s.hostname)}</span>`),
      row("OS", esc(s.platform)),
      row("CPU", `${esc(s.cpuModel)} · ${s.cores} cores`),
      row("Load avg", `${s.loadavg.map((v) => v.toFixed(2)).join(" · ")} <span class="muted">(1 · 5 · 15 min)</span>`),
      row("Uptime", fmtUptime(s.uptime)),
      row("Swap", s.memory.swapTotal ? `${fmtBytes(s.memory.swapUsed)} / ${fmtBytes(s.memory.swapTotal)}` : `<span class="muted">none</span>`),
      row("Webhook app", `${fmtBytes(s.process.rss)} RAM · up ${fmtUptime(s.process.uptime)} · Node ${esc(s.process.node)}`),
    ].join("");
  },
};

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (mounted === "server") views.server.updateSystem(); }, 150);
});

/* ===================== notifications ===================== */
const EVENT_LABEL = {
  test: "Test message", started: "Deploy started", success: "Deploy succeeded", failed: "Deploy failed / timed out",
  cancelled: "Deploy cancelled", server_alert: "Server alert (CPU / RAM / disk)",
};
const TYPE_LABEL = { telegram: "Telegram", discord: "Discord", custom: "Custom webhook" };
const TYPE_BADGE = { telegram: "TG", discord: "DC", custom: "{ }" };
state.channels = null;

async function loadChannels() {
  try {
    state.channels = await api("GET", "/api/notifications");
    if (mounted === "notifications") views.notifications.update();
    updateNotifyNav();
  } catch (err) {
    toast(err.message, "error");
  }
}

function updateNotifyNav() {
  const el = $("#nav-notify");
  const failing = (state.channels || []).filter((c) => c.enabled && c.lastResult && !c.lastResult.ok).length;
  el.hidden = !failing;
  el.textContent = failing;
  el.title = `${failing} channel(s) failing`;
}

function channelDest(ch) {
  if (ch.type === "telegram") return `Chat <span class="mono">${esc(ch.chatId)}</span>${ch.threadId ? ` · topic ${esc(ch.threadId)}` : ""}`;
  if (ch.type === "discord") return `Webhook ${ch.secretsSet.webhookUrl ? "saved" : "<span class='warn'>missing</span>"}${ch.mention ? ` · mentions <span class="mono">${esc(ch.mention)}</span> on failures` : ""}`;
  return `<span class="mono">${esc(ch.method)} ${esc(ch.url)}</span>${ch.secretsSet.secret ? " · signed" : ""}`;
}

views.notifications = {
  title: "Notifications",
  sub: () => "Send deploy results and server alerts to Telegram, Discord or your own API",
  mount(el) {
    el.innerHTML = `
      <div class="banner" id="n-url-hint" style="margin:0 0 14px" hidden></div>
      <div class="toolbar"><span class="muted small">Each channel picks its own events and targets. Failed sends are retried twice.</span>
        <span class="spacer"></span><button class="btn primary" data-action="new-channel">${icon("plus")}Add channel</button></div>
      <div class="channels" id="channels"><div class="card"><div class="empty">Loading…</div></div></div>`;
    loadChannels();
  },
  update() {
    const hint = $("#n-url-hint");
    hint.hidden = Boolean(state.data.settings.publicUrl);
    hint.innerHTML = `Set the <a href="#/settings">Dashboard URL</a> in Settings so messages link straight to the deploy.`;
    if (!state.channels) return;
    const targetName = (id) => { const t = targetById(id); return t ? `${t.projectName} / ${t.name}` : id; };
    $("#channels").innerHTML = state.channels.length ? state.channels.map((ch) => {
      const r = ch.lastResult;
      const last = r
        ? r.ok
          ? `<span class="result-ok">Delivered</span> <span class="muted">· ${esc(EVENT_LABEL[r.event] || r.event)} · <span data-ago="${esc(r.at)}">${ago(r.at)}</span></span>`
          : `<span class="result-bad">Failed: ${esc(r.error)}</span> <span class="muted">· ${esc(EVENT_LABEL[r.event] || r.event)} · <span data-ago="${esc(r.at)}">${ago(r.at)}</span></span>`
        : `<span class="muted">Nothing sent yet</span>`;
      return `<article class="card target${ch.enabled ? "" : " disabled"}">
        <div class="target-head">
          <div class="ch-title"><span class="ch-type ch-${esc(ch.type)}" aria-hidden="true">${TYPE_BADGE[ch.type]}</span>
            <div style="min-width:0"><div class="target-name ellipsis">${esc(ch.name)}</div><div class="target-desc">${TYPE_LABEL[ch.type]}</div></div></div>
          <label class="switch" title="${ch.enabled ? "Enabled" : "Disabled"}">
            <input type="checkbox" data-action="toggle-channel" data-id="${esc(ch.id)}" ${ch.enabled ? "checked" : ""} aria-label="Enable ${esc(ch.name)}" /><span class="track"></span>
          </label>
        </div>
        <dl class="kv">
          <dt>Sends to</dt><dd class="ellipsis">${channelDest(ch)}</dd>
          <dt>Events</dt><dd><div class="chips">${ch.events.map((e) => `<span class="chip">${esc(EVENT_LABEL[e] || e)}</span>`).join("")}</div></dd>
          <dt>Environments</dt><dd>${ch.targets.length ? ch.targets.map((t) => esc(targetName(t))).join(", ") : `<span class="muted">All environments</span>`}</dd>
          <dt>Last send</dt><dd class="small">${last}</dd>
        </dl>
        <div class="target-foot">
          <button class="btn sm" data-action="test-channel" data-id="${esc(ch.id)}">${icon("send")}Send test</button>
          <span class="spacer"></span>
          <button class="icon-btn" data-action="edit-channel" data-id="${esc(ch.id)}" title="Edit" aria-label="Edit ${esc(ch.name)}">${icon("edit")}</button>
          <button class="icon-btn danger" data-action="delete-channel" data-id="${esc(ch.id)}" title="Delete" aria-label="Delete ${esc(ch.name)}">${icon("trash")}</button>
        </div>
      </article>`;
    }).join("") : `<div class="card"><div class="empty">No channels yet. Add Telegram, Discord or a custom API to get deploy results.</div></div>`;
  },
};

function channelForm(channel) {
  const ch = channel || { type: "telegram", name: "", enabled: true, events: ["success", "failed", "server_alert"], targets: [], secretsSet: {} };
  const kept = (field) => ch.secretsSet?.[field] ? "Saved — leave blank to keep" : "";
  const typeFields = {
    telegram: `
      <div class="field"><label for="c-token">Bot token</label><input type="text" id="c-token" class="mono" autocomplete="off" placeholder="${kept("botToken") || "123456789:AAH…"}" />
        <span class="hint">Create a bot with <span class="mono">@BotFather</span> → /newbot.</span></div>
      <div class="form-row">
        <div class="field"><label for="c-chat">Chat ID</label><input type="text" id="c-chat" class="mono" value="${esc(ch.chatId || "")}" placeholder="-1001234567890" /></div>
        <div class="field"><label for="c-thread">Topic ID <span class="muted">(optional)</span></label><input type="text" id="c-thread" class="mono" value="${esc(ch.threadId || "")}" placeholder="for forum groups" /></div>
      </div>
      <div class="help">Add the bot to your group or channel and send it a message. Then open
        <code>https://api.telegram.org/bot&lt;token&gt;/getUpdates</code> and copy <code>chat.id</code>. Group IDs start with <code>-100</code>.</div>`,
    discord: `
      <div class="field"><label for="c-hook">Webhook URL</label><input type="text" id="c-hook" class="mono" autocomplete="off" placeholder="${kept("webhookUrl") || "https://discord.com/api/webhooks/…"}" />
        <span class="hint">Channel settings → Integrations → Webhooks → New Webhook → Copy URL.</span></div>
      <div class="form-row">
        <div class="field"><label for="c-user">Bot name <span class="muted">(optional)</span></label><input type="text" id="c-user" value="${esc(ch.username || "")}" placeholder="Deploy Control" /></div>
        <div class="field"><label for="c-mention">Mention on failure <span class="muted">(optional)</span></label><input type="text" id="c-mention" class="mono" value="${esc(ch.mention || "")}" placeholder="@here or <@&roleId>" /></div>
      </div>`,
    custom: `
      <div class="form-row" style="grid-template-columns:110px 1fr">
        <div class="field"><label for="c-method">Method</label><select id="c-method">${["POST", "PUT"].map((m) => `<option ${ch.method === m ? "selected" : ""}>${m}</option>`).join("")}</select></div>
        <div class="field"><label for="c-url">URL</label><input type="text" id="c-url" class="mono" value="${esc(ch.url || "")}" placeholder="https://example.com/hooks/deploy" /></div>
      </div>
      <div class="field"><label for="c-headers">Extra headers <span class="muted">(optional)</span></label>
        <textarea id="c-headers" rows="2" placeholder="${kept("headers") || "Authorization: Bearer xyz"}"></textarea>
        <span class="hint">One <span class="mono">Name: value</span> per line.${ch.secretsSet?.headers ? ` <label class="check"><input type="checkbox" id="c-clear-headers" />Remove saved headers</label>` : ""}</span></div>
      <div class="field"><label for="c-secret">Signing secret <span class="muted">(optional)</span></label><input type="text" id="c-secret" class="mono" autocomplete="off" placeholder="${kept("secret") || "used for X-Signature-256"}" />
        <span class="hint">If set, each request has <span class="mono">X-Signature-256: sha256=HMAC(body)</span>.${ch.secretsSet?.secret ? ` <label class="check"><input type="checkbox" id="c-clear-secret" />Remove saved secret</label>` : ""}</span></div>
      <div class="help">Body is JSON: <code>{ event, title, text, fields, url, server, sentAt, run, logTail }</code>.
        <code>event</code> is one of <code>started</code>, <code>success</code>, <code>failed</code>, <code>cancelled</code>, <code>server_alert</code>, <code>test</code>.</div>`,
  };

  const targets = state.data.targets;
  openModal(channel ? `Edit ${channel.name}` : "Add notification channel", `
    <form class="form" id="channel-form" novalidate>
      ${channel ? "" : `<div class="field"><label>Type</label><div class="seg" role="radiogroup">
        ${Object.entries(TYPE_LABEL).map(([k, v]) => `<label><input type="radio" name="c-type" value="${k}" ${ch.type === k ? "checked" : ""} />${v}</label>`).join("")}</div></div>`}
      <div class="field"><label for="c-name">Name</label><input type="text" id="c-name" maxlength="60" value="${esc(ch.name)}" placeholder="Team chat" /></div>
      <div id="c-type-fields"></div>
      <div class="field"><label>Events</label><div class="check-grid">
        ${Object.entries(EVENT_LABEL).filter(([k]) => k !== "test").map(([k, v]) => `<label class="check"><input type="checkbox" name="c-event" value="${k}" ${ch.events.includes(k) ? "checked" : ""} />${v}</label>`).join("")}</div></div>
      <div class="field"><label>Environments</label>
        <div class="check-grid">${targets.map((t) => `<label class="check"><input type="checkbox" name="c-target" value="${esc(t.id)}" ${ch.targets.includes(t.id) ? "checked" : ""} />${esc(t.projectName)} / ${esc(t.name)}</label>`).join("")}</div>
        <span class="hint">Leave all unchecked to notify for every environment. Server alerts ignore this.</span></div>
      <label class="switch"><input type="checkbox" id="c-enabled" ${ch.enabled ? "checked" : ""} /><span class="track"></span>Enabled</label>
      <div class="form-error" id="c-error" hidden></div>
      <div class="form-actions">
        <button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${channel ? "Save changes" : "Add channel"}</button>
      </div>
    </form>`, (body) => {
    const form = $("#channel-form", body);
    const currentType = () => channel ? channel.type : $("input[name=c-type]:checked", body).value;
    const renderType = () => { $("#c-type-fields", body).innerHTML = typeFields[currentType()]; };
    renderType();
    $$("input[name=c-type]", body).forEach((r) => r.addEventListener("change", renderType));

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("#c-error", body);
      errEl.hidden = true;
      const val = (id) => $(id, body)?.value ?? "";
      const type = currentType();
      const payload = {
        type,
        name: val("#c-name"),
        enabled: $("#c-enabled", body).checked,
        events: $$("input[name=c-event]:checked", body).map((i) => i.value),
        targets: $$("input[name=c-target]:checked", body).map((i) => i.value),
      };
      if (type === "telegram") Object.assign(payload, { botToken: val("#c-token"), chatId: val("#c-chat"), threadId: val("#c-thread") });
      if (type === "discord") Object.assign(payload, { webhookUrl: val("#c-hook"), username: val("#c-user"), mention: val("#c-mention") });
      if (type === "custom") {
        Object.assign(payload, { method: val("#c-method"), url: val("#c-url"), headers: val("#c-headers"), secret: val("#c-secret") });
        if ($("#c-clear-headers", body)?.checked) payload.clearHeaders = true;
        if ($("#c-clear-secret", body)?.checked) payload.clearSecret = true;
      }
      try {
        const saved = channel
          ? await api("PUT", `/api/notifications/${encodeURIComponent(channel.id)}`, payload)
          : await api("POST", "/api/notifications", payload);
        closeModal();
        toast(channel ? "Channel saved" : "Channel added — sending a test…", "success");
        if (!channel) await testChannel(saved.id);
        loadChannels();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    });
  });
}

async function testChannel(id) {
  try {
    await api("POST", `/api/notifications/${encodeURIComponent(id)}/test`);
    toast("Test message delivered", "success");
  } catch (err) {
    toast(`Test failed: ${err.message}`, "error");
  } finally {
    loadChannels();
  }
}

/* ---------- theme ---------- */
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const effectiveTheme = () => {
  const t = document.documentElement.dataset.theme;
  return t === "auto" ? (darkQuery.matches ? "dark" : "light") : t;
};

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  syncThemeButton();
  const select = $("#s-theme");
  if (select) select.value = theme;
  lastFavicon = "";
  if (state.data) updateFavicon();
  if (mounted === "server") views.server.updateSystem();
}

function syncThemeButton() {
  const dark = effectiveTheme() === "dark";
  const btn = $("#btn-theme");
  btn.innerHTML = icon(dark ? "sun" : "moon");
  btn.title = dark ? "Switch to light theme" : "Switch to dark theme";
  btn.setAttribute("aria-label", btn.title);
}

$("#btn-theme").addEventListener("click", () => setTheme(effectiveTheme() === "dark" ? "light" : "dark"));
darkQuery.addEventListener("change", syncThemeButton);
syncThemeButton();

/* ===================== projects, environments & servers ===================== */
const projectById = (id) => state.data?.projects.find((p) => p.id === id);
const serverById = (id) => state.data?.servers.find((s) => s.id === id);
const PROJECT_COLORS = ["#6d7cff", "#22a2c3", "#2fa36b", "#d08a1d", "#d4574e", "#a05cd6", "#c2508f", "#6b7785"];

// "Project / Environment" label with the project's colour dot.
function envLabel(item) {
  const t = targetById(item.targetId || item.id);
  const projectId = item.projectId ?? t?.projectId;
  const project = projectById(projectId);
  const projectName = project?.name ?? item.projectName;
  const name = item.targetName ?? t?.name ?? item.targetId;
  return `<span class="env-label"><span class="pdot" style="background:${esc(project?.color || "var(--faint)")}"></span>${projectName ? `<span class="muted">${esc(projectName)}&nbsp;/&nbsp;</span>` : ""}${esc(name)}</span>`;
}

function serverChip(serverId) {
  const s = serverById(serverId);
  if (!s) return `<span class="chip">${icon("server")}?</span>`;
  return `<span class="chip" title="${esc(s.type === "ssh" ? `${s.user}@${s.host}:${s.port || 22}` : "this machine")}">${icon("server")}${esc(s.name)}</span>`;
}

function envCard(t) {
  const last = runs().find((r) => r.targetId === t.id);
  const envCount = Object.keys(t.env || {}).length;
  const missing = t.scriptExists === false
    ? `<div class="warn">${t.mode === "commands" ? "Working folder not found" : "Script not found"} on this server</div>` : "";
  const how = t.mode === "commands"
    ? `<div class="mono ellipsis" title="${esc(t.workDir)}">${esc(t.workDir)}</div><div class="muted small">${t.commands.split("\n").filter((l) => l.trim()).length} command line(s)${t.stopOnError ? " · stops on first error" : ""}</div>${missing}`
    : `<div class="mono ellipsis" title="${esc(t.scriptPath)}">${esc(t.scriptPath)}</div>${missing}`;
  return `<article class="card target${t.enabled ? "" : " disabled"}">
    <div class="target-head">
      <div style="min-width:0"><div class="target-name ellipsis">${esc(t.name)}</div>
        ${t.description ? `<div class="target-desc">${esc(t.description)}</div>` : ""}</div>
      <label class="switch" title="${t.enabled ? "Enabled" : "Disabled"}">
        <input type="checkbox" data-action="toggle-target" data-id="${esc(t.id)}" ${t.enabled ? "checked" : ""} aria-label="Enable ${esc(t.name)}" /><span class="track"></span>
      </label>
    </div>
    <dl class="kv">
      <dt>Server</dt><dd>${serverChip(t.serverId)}</dd>
      <dt>Branch</dt><dd><span class="chip">${icon("branch")}${esc(t.branch)}</span> <span class="muted small">${t.autoDeploy ? "deploys on merge" : "manual only"}</span></dd>
      <dt>Repository</dt><dd>${t.effectiveRepo ? `<span class="mono">${esc(t.effectiveRepo)}</span>` : `<span class="muted">any</span>`}</dd>
      <dt>${t.mode === "commands" ? "Commands" : "Script"}</dt><dd>${how}</dd>
      <dt>Timeout</dt><dd>${t.timeoutMin ? `${t.timeoutMin} min` : `<span class="muted">none</span>`}${envCount ? ` <span class="muted small">· ${envCount} env var(s)</span>` : ""}</dd>
      ${t.repoDir || t.healthUrl ? `<dt>Live commit</dt><dd>${liveCommit(t)}${t.healthUrl ? ` <span class="muted small">· health checked</span>` : ""}${t.autoRollback ? ` <span class="muted small">· auto rollback</span>` : ""}</dd>` : ""}
      <dt>Last deploy</dt><dd>${last ? `<a href="${runHref(last.id)}">${badge(last.status)}</a> <span class="muted small" data-ago="${esc(last.startedAt)}">${ago(last.startedAt)}</span>` : `<span class="muted">never</span>`}</dd>
    </dl>
    <div class="target-foot">
      <button class="btn sm" data-action="deploy-target" data-id="${esc(t.id)}" ${t.enabled ? "" : "disabled"}>${icon("play")}Deploy now</button>
      <span class="spacer"></span>
      <button class="icon-btn" data-action="edit-target" data-id="${esc(t.id)}" title="Edit" aria-label="Edit ${esc(t.name)}">${icon("edit")}</button>
      <button class="icon-btn danger" data-action="delete-target" data-id="${esc(t.id)}" title="Delete" aria-label="Delete ${esc(t.name)}">${icon("trash")}</button>
    </div>
  </article>`;
}

function projectStats(projectId) {
  const list = runs().filter((r) => (r.projectId ?? targetById(r.targetId)?.projectId) === projectId);
  const finished = list.filter((r) => r.status !== "running" && r.status !== "cancelled").slice(0, 30);
  const ok = finished.filter((r) => r.status === "success").length;
  return { list, rate: finished.length ? Math.round((ok / finished.length) * 100) : null, last: list[0] };
}

views.projects = {
  title: "Projects",
  sub: () => `${state.data.projects.length} project(s) · ${state.data.targets.length} environment(s) on ${state.data.servers.length} server(s)`,
  mount(el) {
    el.innerHTML = `
      <div class="toolbar"><span class="muted small">A project is one application. Its environments (staging, production…) each deploy to a server when their branch is merged.</span>
        <span class="spacer"></span><button class="btn primary" data-action="new-project">${icon("plus")}New project</button></div>
      <div class="projects" id="projects"></div>`;
  },
  update() {
    const d = state.data;
    $("#projects").innerHTML = d.projects.length ? d.projects.map((p) => {
      const envs = d.targets.filter((t) => t.projectId === p.id);
      const { rate, last } = projectStats(p.id);
      return `<article class="card project" style="--pc:${esc(p.color)}">
        <div class="project-head">
          <a class="project-name" href="#/project?id=${encodeURIComponent(p.id)}"><span class="pdot lg"></span>${esc(p.name)}</a>
          <div class="row-actions">
            <button class="icon-btn" data-action="edit-project" data-id="${esc(p.id)}" title="Edit project" aria-label="Edit ${esc(p.name)}">${icon("edit")}</button>
            <button class="icon-btn danger" data-action="delete-project" data-id="${esc(p.id)}" title="Delete project" aria-label="Delete ${esc(p.name)}">${icon("trash")}</button>
          </div>
        </div>
        <div class="project-meta">
          ${p.repoSlug ? `<span class="mono">${esc(p.repoSlug)}</span>` : `<span class="muted">any repository</span>`}
          <span class="muted">· ${rate == null ? "no deploys yet" : `${rate}% success`}</span>
          ${last ? `<span class="muted">· last <span data-ago="${esc(last.startedAt)}">${ago(last.startedAt)}</span></span>` : ""}
        </div>
        ${p.description ? `<div class="target-desc" style="padding:0 18px 8px">${esc(p.description)}</div>` : ""}
        <ul class="env-list">${envs.map((t) => {
          const lastRun = runs().find((r) => r.targetId === t.id);
          return `<li class="${t.enabled ? "" : "disabled"}">
            <div style="min-width:0"><div class="env-name ellipsis">${esc(t.name)}</div>
              <div class="cell-sub"><span class="chip">${icon("branch")}${esc(t.branch)}</span>${serverChip(t.serverId)}</div></div>
            <div>${lastRun ? `<a href="${runHref(lastRun.id)}">${badge(lastRun.status)}</a>` : `<span class="muted small">never</span>`}</div>
            <button class="icon-btn" data-action="deploy-target" data-id="${esc(t.id)}" title="Deploy ${esc(t.name)}" aria-label="Deploy ${esc(t.name)}" ${t.enabled ? "" : "disabled"}>${icon("play")}</button>
          </li>`;
        }).join("") || `<li class="muted small">No environments yet.</li>`}</ul>
        <div class="target-foot">
          <a class="btn sm" href="#/project?id=${encodeURIComponent(p.id)}">Open</a>
          <button class="btn sm ghost" data-action="new-target" data-id="${esc(p.id)}">${icon("plus")}Environment</button>
        </div>
      </article>`;
    }).join("") : `<div class="card"><div class="empty">No projects yet.</div></div>`;
  },
};

views.project = {
  title: "Project",
  sub: () => {
    const p = projectById(state.route.params.get("id"));
    return p ? (p.repoSlug ? `Repository ${p.repoSlug}` : "Any repository") : "";
  },
  mount(el) {
    el.innerHTML = `
      <div class="toolbar"><a class="btn ghost sm" href="#/projects">← All projects</a><span class="spacer"></span>
        <span id="p-actions" style="display:flex;gap:8px"></span></div>
      <div id="p-missing" hidden class="card"><div class="empty">Project not found. <a href="#/projects">Back to projects</a></div></div>
      <div id="p-body">
        <div class="kpis" id="p-kpis" style="grid-template-columns:repeat(4,minmax(0,1fr))"></div>
        <div class="toolbar"><h2 class="section-title">Environments</h2><span class="spacer"></span><span id="p-add"></span></div>
        <div class="targets section" id="p-envs"></div>
        <section class="card section"><div class="card-head"><h2>Bitbucket setup</h2></div><div class="card-body" id="p-setup"></div></section>
        <section class="card"><div class="card-head"><h2>Recent deployments</h2></div><div class="card-body flush" id="p-runs"></div></section>
      </div>`;
  },
  update() {
    const id = state.route.params.get("id");
    const p = projectById(id);
    $("#p-missing").hidden = Boolean(p);
    $("#p-body").hidden = !p;
    if (!p) return;
    $("#page-title").innerHTML = `<span class="pdot lg" style="background:${esc(p.color)}"></span>${esc(p.name)}`;
    $("#p-actions").innerHTML = `
      <button class="btn" data-action="edit-project" data-id="${esc(p.id)}">${icon("edit")}Edit project</button>
      <button class="btn danger" data-action="delete-project" data-id="${esc(p.id)}">${icon("trash")}Delete</button>`;
    $("#p-add").innerHTML = `<button class="btn primary" data-action="new-target" data-id="${esc(p.id)}">${icon("plus")}Add environment</button>`;
    const envs = state.data.targets.filter((t) => t.projectId === p.id);
    const { list, rate, last } = projectStats(p.id);
    const fails = list.filter((r) => FAILED.has(r.status) && now() - new Date(r.startedAt) < 7 * 86400e3).length;
    $("#p-kpis").innerHTML = [
      kpi("Environments", envs.length, `${envs.filter((t) => t.enabled).length} enabled`),
      kpi("Success rate", rate == null ? "—" : `${rate}%`, "last 30 finished deploys"),
      kpi("Last deploy", last ? STATUS_LABEL[last.status] || last.status : "—", last ? `<span data-ago="${esc(last.startedAt)}">${ago(last.startedAt)}</span>` : "never"),
      kpi("Failures", fails, "in the last 7 days"),
    ].join("");
    $("#p-envs").innerHTML = envs.map(envCard).join("") || `<div class="card"><div class="empty">No environments. Add one to start deploying this project.</div></div>`;
    const branches = [...new Set(envs.filter((t) => t.autoDeploy).map((t) => t.branch))];
    $("#p-setup").innerHTML = `
      <ol class="steps">
        <li>In Bitbucket, open <strong>${esc(p.repoSlug || "the repository")}</strong> → Repository settings → Webhooks → Add webhook.</li>
        <li>URL: <span class="code-line" style="display:inline-flex">${esc(state.data.settings.publicUrl || location.origin)}/webhook/bitbucket?token=&lt;WEBHOOK_SECRET&gt;</span></li>
        <li>Trigger: <strong>Pull request → Merged</strong>. One webhook per repository is enough for all its environments.</li>
        <li>Merges into ${branches.length ? branches.map((b) => `<span class="chip">${esc(b)}</span>`).join(" ") : "<span class='muted'>(no auto-deploy branches yet)</span>"} will deploy automatically.</li>
      </ol>`;
    $("#p-runs").innerHTML = runsTable(list.slice(0, 15), { compact: true });
  },
};

function projectForm(project) {
  const p = project || { name: "", description: "", repoSlug: "", color: PROJECT_COLORS[state.data.projects.length % PROJECT_COLORS.length] };
  openModal(project ? `Edit ${project.name}` : "New project", `
    <form class="form" id="project-form" novalidate>
      <div class="field"><label for="p-name">Name</label><input type="text" id="p-name" maxlength="60" value="${esc(p.name)}" placeholder="MES" /></div>
      <div class="field"><label for="p-repo">Bitbucket repository</label><input type="text" id="p-repo" class="mono" value="${esc(p.repoSlug)}" placeholder="workspace/repo-slug" />
        <span class="hint">Merges from this repository deploy this project's environments. Leave empty to accept any repository.</span></div>
      <div class="field"><label for="p-desc">Description</label><input type="text" id="p-desc" maxlength="300" value="${esc(p.description)}" placeholder="Optional" /></div>
      <div class="field"><label>Colour</label><div class="swatches" role="radiogroup">
        ${PROJECT_COLORS.map((c) => `<label class="swatch" style="--c:${c}"><input type="radio" name="p-color" value="${c}" ${p.color === c ? "checked" : ""} aria-label="Colour ${c}" /><span></span></label>`).join("")}</div></div>
      <div class="form-error" id="p-error" hidden></div>
      <div class="form-actions"><button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${project ? "Save changes" : "Create project"}</button></div>
    </form>`, (body) => {
    $("#project-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = {
        name: $("#p-name", body).value,
        repoSlug: $("#p-repo", body).value,
        description: $("#p-desc", body).value,
        color: $("input[name=p-color]:checked", body)?.value,
      };
      try {
        const saved = project
          ? await api("PUT", `/api/projects/${encodeURIComponent(project.id)}`, payload)
          : await api("POST", "/api/projects", payload);
        closeModal();
        toast(project ? "Project saved" : "Project created", "success");
        await refresh();
        if (!project) location.hash = `#/project?id=${encodeURIComponent(saved.id)}`;
      } catch (err) {
        $("#p-error", body).textContent = err.message;
        $("#p-error", body).hidden = false;
      }
    });
  });
}

/* ---------- servers ---------- */
function statMeters(stats) {
  if (!stats) return "";
  const row = (label, pct, text) => {
    const lvl = level(pct ?? 0);
    return `<div class="mini-meter"><span class="mini-label">${label}</span>${meterBar(pct, lvl, label)}<span class="mini-fig num">${pct == null ? "—" : `${Math.round(pct)}%`}</span>${levelTag(lvl) || "<span></span>"}<span class="muted small ellipsis">${text}</span></div>`;
  };
  return `<div class="mini-meters">
    ${row("CPU", stats.cpu, stats.cores ? `${stats.cores} cores · load ${(stats.loadavg || []).map((v) => v.toFixed(2)).join(" ")}` : "")}
    ${row("RAM", stats.memory?.usedPct, stats.memory ? `${fmtBytes(stats.memory.used)} / ${fmtBytes(stats.memory.total)}` : "")}
    ${row("Disk", stats.disk?.usedPct, stats.disk ? `${fmtBytes(stats.disk.free)} free of ${fmtBytes(stats.disk.total)}` : "")}
  </div>`;
}

// Local stats come from the live monitor; remote ones from the last check.
function localStats() {
  const s = sys.data;
  if (!s) return null;
  const root = s.disks.find((d) => d.mountPoint === "/") || s.disks[0];
  return { cpu: s.cpu, cores: s.cores, loadavg: s.loadavg, memory: s.memory, disk: root, hostname: s.hostname, os: s.platform, uptime: s.uptime };
}

views.servers = {
  title: "Servers",
  sub: () => `${state.data.servers.length} server(s) · deploys run over SSH on remote servers`,
  mount(el) {
    el.innerHTML = `
      <div class="toolbar"><span class="muted small">One deploy runs per server at a time; different servers deploy in parallel (up to ${esc(state.data.settings.maxParallel)}).</span>
        <span class="spacer"></span><button class="btn primary" data-action="new-server">${icon("plus")}Add server</button></div>
      <section class="card section" id="ssh-key-card"></section>
      <div class="targets" id="servers"></div>`;
    loadSystem(true);
    this.autoCheck();
    // #/servers?disk=<serverId>&path=/x opens the disk dialog (linked from Monitor).
    const params = new URLSearchParams(state.route.params || "");
    if (params.get("disk") && can("admin")) diskDialog(params.get("disk"), params.get("path") || "/");
  },
  // Refresh remote stats when the page opens, if older than 2 minutes.
  async autoCheck() {
    for (const s of state.data.servers) {
      if (s.type !== "ssh") continue;
      if (s.lastCheck && Date.now() - new Date(s.lastCheck.at) < 120_000) continue;
      if (mounted !== "servers") return;
      this.checking.add(s.id);
      this.update();
      try { await api("POST", `/api/servers/${encodeURIComponent(s.id)}/check`); } catch { /* shown on card */ }
      this.checking.delete(s.id);
      await refresh();
    }
  },
  checking: new Set(),
  updateSystem() { if (mounted === "servers") this.update(); },
  update() {
    const d = state.data;
    $("#ssh-key-card").innerHTML = `
      <div class="card-head"><h2>Deploy SSH key</h2><span class="muted small">This dashboard connects to remote servers with this key</span></div>
      <div class="card-body">${d.sshPublicKey ? `
        <div class="code-line"><span class="ellipsis" style="flex:1">${esc(d.sshPublicKey)}</span>
          <button class="btn sm" data-action="copy-key">${icon("copy")}Copy</button></div>
        <p class="muted small" style="margin:10px 0 0">On each remote server, as the deploy user, add it to <span class="mono">~/.ssh/authorized_keys</span>:</p>
        <div class="code-line" style="margin-top:6px"><span class="ellipsis" style="flex:1">mkdir -p ~/.ssh &amp;&amp; echo '${esc(d.sshPublicKey)}' &gt;&gt; ~/.ssh/authorized_keys &amp;&amp; chmod 600 ~/.ssh/authorized_keys</span>
          <button class="btn sm" data-action="copy-key-cmd">${icon("copy")}Copy command</button></div>`
        : `<div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap"><span class="muted">No deploy key yet. Generate one, then add its public key to each remote server. Servers can also use their own key file.</span>
            <button class="btn primary" data-action="gen-key">Generate deploy key</button></div>`}
      </div>`;

    $("#servers").innerHTML = d.servers.map((s) => {
      const envs = d.targets.filter((t) => t.serverId === s.id);
      const checking = this.checking.has(s.id);
      const lc = s.lastCheck;
      const stats = s.type === "local" ? localStats() : lc?.ok ? lc.stats : null;
      const status = s.type === "local"
        ? `<span class="result-ok">● This machine</span>`
        : checking ? `<span class="muted">Checking…</span>`
          : !lc ? `<span class="muted">Not checked yet</span>`
            : lc.ok ? `<span class="result-ok">● Reachable</span> <span class="muted small">${lc.latencyMs} ms · <span data-ago="${esc(lc.at)}">${ago(lc.at)}</span></span>`
              : `<span class="result-bad">● Unreachable: ${esc(lc.error)}</span> <span class="muted small">· <span data-ago="${esc(lc.at)}">${ago(lc.at)}</span></span>`;
      return `<article class="card target">
        <div class="target-head">
          <div style="min-width:0"><div class="target-name ellipsis">${esc(s.name)}</div>
            <div class="target-desc mono">${s.type === "ssh" ? `${esc(s.user)}@${esc(s.host)}:${esc(s.port || 22)}` : "local"}${stats?.hostname ? ` · ${esc(stats.hostname)}` : ""}</div></div>
          <div class="small" style="text-align:right">${status}</div>
        </div>
        ${s.description ? `<div class="target-desc" style="padding:0 18px 6px">${esc(s.description)}</div>` : ""}
        <div style="padding:4px 18px 12px">${stats ? statMeters(stats) : `<div class="muted small">${s.type === "ssh" ? "Run a check to see CPU, RAM and disk." : "Loading…"}</div>`}</div>
        <dl class="kv">
          <dt>Environments</dt><dd>${envs.length ? envs.map((t) => envLabel({ targetId: t.id })).join("<br>") : `<span class="muted">none</span>`}</dd>
          ${stats?.os ? `<dt>OS</dt><dd>${esc(stats.os)}${stats.uptime ? ` <span class="muted small">· up ${fmtUptime(stats.uptime)}</span>` : ""}</dd>` : ""}
          ${s.type === "ssh" ? `<dt>Key</dt><dd class="mono small ellipsis">${esc(s.keyPath || "dashboard deploy key")}</dd>` : ""}
        </dl>
        <div class="target-foot">
          ${s.type === "ssh" ? `<button class="btn sm" data-action="check-server" data-id="${esc(s.id)}" ${checking ? "disabled" : ""}>${icon("activity")}Check now</button>` : `<a class="btn sm" href="#/server">${icon("cpu")}Monitor</a>`}
          <button class="btn sm" data-action="disk-clean" data-id="${esc(s.id)}">${icon("folder")}Disk</button>
          <span class="spacer"></span>
          <button class="icon-btn" data-action="edit-server" data-id="${esc(s.id)}" title="Edit" aria-label="Edit ${esc(s.name)}">${icon("edit")}</button>
          ${s.type === "ssh" ? `<button class="icon-btn danger" data-action="delete-server" data-id="${esc(s.id)}" title="Delete" aria-label="Delete ${esc(s.name)}">${icon("trash")}</button>` : ""}
        </div>
      </article>`;
    }).join("");
  },
};

function serverForm(server) {
  const s = server || { name: "", description: "", type: "ssh", host: "", user: "", port: 22, keyPath: "" };
  const local = s.type === "local";
  openModal(server ? `Edit ${server.name}` : "Add server", `
    <form class="form" id="server-form" novalidate>
      <div class="field"><label for="s-name">Name</label><input type="text" id="s-name" maxlength="60" value="${esc(s.name)}" placeholder="Production 1" /></div>
      <div class="field"><label for="s-desc">Description</label><input type="text" id="s-desc" maxlength="200" value="${esc(s.description || "")}" placeholder="Optional" /></div>
      ${local ? "" : `
      <div class="form-row" style="grid-template-columns:1fr 110px">
        <div class="field"><label for="s-host">Host / IP</label><input type="text" id="s-host" class="mono" value="${esc(s.host)}" placeholder="192.168.100.30" /></div>
        <div class="field"><label for="s-port">SSH port</label><input type="number" id="s-port" min="1" max="65535" value="${esc(s.port || 22)}" /></div>
      </div>
      <div class="field"><label for="s-user">SSH user</label><input type="text" id="s-user" class="mono" value="${esc(s.user)}" placeholder="builder" /></div>
      <div class="field"><label for="s-key">Private key file <span class="muted">(optional)</span></label><input type="text" id="s-key" class="mono" value="${esc(s.keyPath || "")}" placeholder="blank = the dashboard's deploy key" />
        <span class="hint">Absolute path on the machine running this dashboard. Password login is not supported.</span></div>
      <div class="help">The first connection trusts and remembers the server's host key. After saving, the dashboard checks the connection.</div>`}
      <div class="form-error" id="s-error" hidden></div>
      <div class="form-actions"><button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${server ? "Save changes" : "Add server"}</button></div>
    </form>`, (body) => {
    $("#server-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = (id) => $(id, body)?.value ?? "";
      const payload = local
        ? { name: val("#s-name"), description: val("#s-desc") }
        : { name: val("#s-name"), description: val("#s-desc"), host: val("#s-host"), port: Number(val("#s-port")), user: val("#s-user"), keyPath: val("#s-key") };
      try {
        const saved = server
          ? await api("PUT", `/api/servers/${encodeURIComponent(server.id)}`, payload)
          : await api("POST", "/api/servers", payload);
        closeModal();
        toast(server ? "Server saved" : "Server added — checking connection…", "success");
        await refresh();
        if (!local) await actions["check-server"](saved.id);
      } catch (err) {
        $("#s-error", body).textContent = err.message;
        $("#s-error", body).hidden = false;
      }
    });
  });
}

/* ===================== accounts ===================== */
const ROLE_INFO = {
  viewer: "Can see everything, can't change anything",
  deployer: "Viewer + deploy, rerun, cancel, manage the queue, check servers",
  admin: "Everything: projects, servers, environments, notifications, settings, users",
};
const ROLE_RANK = { viewer: 1, deployer: 2, admin: 3 };
const can = (role) => ROLE_RANK[state.data?.user?.role] >= ROLE_RANK[role];

function goToLogin() {
  location.href = `/login?next=${encodeURIComponent(location.pathname)}${location.hash}`;
}

views.users = {
  title: "Users",
  sub: () => "Who can sign in, and what they may do",
  mount(el) {
    el.innerHTML = `
      <div class="toolbar"><span class="muted small">Roles: <strong>viewer</strong> — ${ROLE_INFO.viewer}. <strong>deployer</strong> — ${ROLE_INFO.deployer}. <strong>admin</strong> — ${ROLE_INFO.admin}.</span>
        <span class="spacer"></span><button class="btn primary" data-action="new-user">${icon("plus")}Add user</button></div>
      <section class="card"><div class="card-body flush" id="users"><div class="empty">Loading…</div></div></section>`;
    this.load();
  },
  async load() {
    try {
      state.users = await api("GET", "/api/users");
      this.update();
    } catch (err) {
      $("#users").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  },
  update() {
    const el = $("#users");
    if (!el || !state.users) return;
    const me = state.data.user?.id;
    el.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>User</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead>
      <tbody>${state.users.map((u) => `<tr>
        <td><div class="cell-main">${esc(u.name || u.username)}${u.id === me ? ` <span class="muted small">(you)</span>` : ""}</div>
          <div class="cell-sub mono">${esc(u.username)}${u.fromEnv ? ` <span class="faint">· also signs in with .env password</span>` : ""}</div></td>
        <td><span class="chip">${esc(u.role)}</span></td>
        <td>${u.disabled ? `<span class="result-bad">Disabled</span>` : `<span class="result-ok">Active</span>`}</td>
        <td>${u.lastLoginAt ? `<span data-ago="${esc(u.lastLoginAt)}">${ago(u.lastLoginAt)}</span>` : `<span class="muted">never</span>`}</td>
        <td><div class="row-actions">
          <button class="icon-btn" data-action="edit-user" data-id="${esc(u.id)}" title="Edit" aria-label="Edit ${esc(u.username)}">${icon("edit")}</button>
          ${u.id === me ? "" : `<button class="icon-btn danger" data-action="delete-user" data-id="${esc(u.id)}" title="Delete" aria-label="Delete ${esc(u.username)}">${icon("trash")}</button>`}
        </div></td></tr>`).join("")}</tbody></table></div>`;
  },
  onState() { this.load(); },
};

function userForm(user) {
  const u = user || { username: "", name: "", role: "deployer", disabled: false };
  const isMe = user && user.id === state.data.user?.id;
  openModal(user ? `Edit ${user.username}` : "Add user", `
    <form class="form" id="user-form" novalidate>
      <div class="form-row">
        <div class="field"><label for="u-username">Username</label><input type="text" id="u-username" class="mono" value="${esc(u.username)}" autocomplete="off" ${user ? "readonly" : ""} /></div>
        <div class="field"><label for="u-name">Full name</label><input type="text" id="u-name" maxlength="60" value="${esc(u.name || "")}" /></div>
      </div>
      <div class="field"><label>Role</label><div class="seg" role="radiogroup">
        ${Object.keys(ROLE_INFO).map((r) => `<label><input type="radio" name="u-role" value="${r}" ${u.role === r ? "checked" : ""} ${isMe ? "disabled" : ""} />${r}</label>`).join("")}</div>
        <span class="hint" id="u-role-hint">${ROLE_INFO[u.role]}</span></div>
      <div class="field"><label for="u-pass">${user ? "New password" : "Password"}</label><input type="password" id="u-pass" autocomplete="new-password" placeholder="${user ? "leave blank to keep" : "at least 10 characters"}" />
        ${user ? `<span class="hint">Setting a new password signs this user out everywhere.</span>` : ""}</div>
      ${user && !isMe ? `<label class="switch"><input type="checkbox" id="u-disabled" ${u.disabled ? "checked" : ""} /><span class="track"></span>Disabled (can't sign in)</label>` : ""}
      <div class="form-error" id="u-error" hidden></div>
      <div class="form-actions"><button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${user ? "Save changes" : "Add user"}</button></div>
    </form>`, (body) => {
    $$("input[name=u-role]", body).forEach((r) => r.addEventListener("change", () => { $("#u-role-hint", body).textContent = ROLE_INFO[r.value]; }));
    $("#user-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = { name: $("#u-name", body).value };
      if (!isMe) payload.role = $("input[name=u-role]:checked", body).value;
      if ($("#u-pass", body).value) payload.password = $("#u-pass", body).value;
      if ($("#u-disabled", body)) payload.disabled = $("#u-disabled", body).checked;
      try {
        if (user) await api("PUT", `/api/users/${encodeURIComponent(user.id)}`, payload);
        else await api("POST", "/api/users", { ...payload, username: $("#u-username", body).value });
        closeModal();
        toast(user ? "User saved" : "User added", "success");
        views.users.load();
      } catch (err) {
        $("#u-error", body).textContent = err.message;
        $("#u-error", body).hidden = false;
      }
    });
  });
}

function passwordForm() {
  openModal("Change your password", `
    <form class="form" id="pw-form" novalidate>
      <div class="field"><label for="pw-cur">Current password</label><input type="password" id="pw-cur" autocomplete="current-password" /></div>
      <div class="field"><label for="pw-new">New password</label><input type="password" id="pw-new" autocomplete="new-password" placeholder="at least 10 characters" /></div>
      <div class="field"><label for="pw-new2">Repeat new password</label><input type="password" id="pw-new2" autocomplete="new-password" /></div>
      <div class="form-error" id="pw-error" hidden></div>
      <div class="form-actions"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">Change password</button></div>
    </form>`, (body) => {
    $("#pw-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = $("#pw-error", body);
      err.hidden = true;
      if ($("#pw-new", body).value !== $("#pw-new2", body).value) {
        err.textContent = "The new passwords don't match";
        err.hidden = false;
        return;
      }
      try {
        await api("POST", "/api/me/password", { current: $("#pw-cur", body).value, next: $("#pw-new", body).value });
        closeModal();
        toast("Password changed. Other devices were signed out.", "success");
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      }
    });
  });
}

/* ===================== routing ===================== */
let mounted = null;

function parseRoute() {
  const [pathPart, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const aliases = { targets: "projects" };
  const name = aliases[pathPart] || pathPart;
  const view = views[name] ? name : "overview";
  const params = new URLSearchParams(query);
  const run = Number(params.get("run")) || null;
  params.delete("run");
  return { view, run, params };
}

// Keep the current page (and its params) and open a run on top of it.
function runHref(id) {
  const params = new URLSearchParams(state.route.params || "");
  params.set("run", id);
  return `#/${state.route.view}?${params}`;
}

function onRoute() {
  state.route = parseRoute();
  if (!state.data) return;
  const pageKey = `${state.route.view}?${state.route.params}`;
  if (mounted !== state.route.view || state.mountedKey !== pageKey) {
    state.mountedKey = pageKey;
    views[mounted]?.unmount?.();
    mounted = state.route.view;
    views[mounted].mount($("#view"));
    $("#view").scrollTop = 0;
  }
  updateAll();
}

/* ===================== chrome (sidebar/topbar) ===================== */
function updateChrome() {
  const d = state.data;
  const view = views[state.route.view];
  $("#page-title").textContent = view.title;
  $("#page-sub").textContent = view.sub();
  const navKey = state.route.view === "project" ? "projects" : state.route.view;
  $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === navKey));

  const qCount = $("#nav-queue");
  qCount.hidden = !d.queue.length;
  qCount.textContent = d.queue.length;
  const fails = runs().filter((r) => FAILED.has(r.status) && now() - new Date(r.startedAt) < 86400e3).length;
  const fCount = $("#nav-failed");
  fCount.hidden = !fails;
  fCount.textContent = fails;
  fCount.title = `${fails} failed in the last 24h`;

  const engine = $("#engine");
  engine.className = `engine${d.deploying ? " running" : d.paused ? " paused" : ""}`;
  $("#engine-text").textContent = d.deploying
    ? `Deploying ${d.running.length > 1 ? `${d.running.length} environments` : d.current?.targetName || ""}${d.queue.length ? ` · ${d.queue.length} queued` : ""}`
    : d.paused ? `Paused${d.queue.length ? ` · ${d.queue.length} queued` : ""}` : "Idle";

  const pauseBtn = $("#btn-pause");
  pauseBtn.innerHTML = d.paused ? `${icon("play")}<span>Resume queue</span>` : `${icon("pause")}<span>Pause queue</span>`;

  const notes = [];
  if (d.paused) notes.push(`<strong>Queue paused.</strong> ${d.queue.length} deploy(s) waiting. New merges are queued but won't start.`);
  for (const t of d.targets) {
    if (t.enabled && t.scriptExists === false) {
      notes.push(`<strong>${esc(t.projectName)} / ${esc(t.name)}:</strong> ${t.mode === "commands" ? "working folder" : "deploy script"} not found at <span class="mono">${esc(t.mode === "commands" ? t.workDir : t.scriptPath)}</span>.`);
    }
  }
  if (!d.targets.some((t) => t.enabled && t.autoDeploy)) notes.push("No enabled auto-deploy environment: merges will be ignored.");
  const down = d.servers.filter((s) => s.type === "ssh" && s.lastCheck && !s.lastCheck.ok && d.targets.some((t) => t.serverId === s.id && t.enabled));
  for (const s of down) notes.push(`<strong>Server ${esc(s.name)}</strong> was unreachable at its last check. <a href="#/servers">Check servers</a>`);
  const banner = $("#banner");
  banner.hidden = !notes.length;
  banner.innerHTML = notes.join("<br>");

  document.body.dataset.role = d.user?.role || "viewer";
  $("#whoami").innerHTML = d.user
    ? `<div class="me"><div style="min-width:0"><div class="ellipsis"><strong>${esc(d.user.name || d.user.username)}</strong></div><div class="muted small">${esc(d.user.role)}</div></div>
        <button class="icon-btn" data-action="change-password" title="Change password" aria-label="Change password">${icon("key")}</button>
        <button class="icon-btn" data-action="logout" title="Sign out" aria-label="Sign out">${icon("logout")}</button></div>`
    : "";
  document.title = d.deploying ? `● Deploying · Deploy Control` : "Deploy Control";
  updateFavicon();
}

let lastFavicon = "";
function updateFavicon() {
  const d = state.data;
  const latest = runs().find((r) => r.status !== "running");
  const css = getComputedStyle(document.documentElement);
  const color = d.deploying ? css.getPropertyValue("--running")
    : latest && FAILED.has(latest.status) ? css.getPropertyValue("--failed")
      : css.getPropertyValue("--success");
  if (color === lastFavicon) return;
  lastFavicon = color;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color.trim() || "#888";
  ctx.beginPath();
  ctx.roundRect(4, 4, 24, 24, 7);
  ctx.fill();
  $("#favicon").href = canvas.toDataURL();
}

function setConn(live) {
  state.connected = live;
  const el = $("#conn");
  el.className = `conn ${live ? "live" : "down"}`;
  $("#conn-text").textContent = live ? "Live" : "Reconnecting…";
}

// Commit of the environment's newest finished run that recorded one.
function liveCommit(t) {
  const run = state.data.history.find((r) => r.targetId === t.id && r.commit && r.status !== "running");
  if (!run) return `<span class="muted">not recorded yet</span>`;
  return `<a href="${runHref(run.id)}" class="mono" title="${esc(run.commitSubject || "")}">${esc(run.commit.slice(0, 10))}</a>`;
}

/* ===================== disk cleanup ===================== */
const fmtKb = (kb) => {
  if (kb == null || Number.isNaN(kb)) return "—";
  const units = ["KB", "MB", "GB", "TB"];
  let v = kb;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
};

function diskDialog(serverId, startPath) {
  const server = state.data.servers.find((x) => x.id === serverId);
  if (!server) return;
  openModal(`Disk space · ${server.name}`, `<div id="disk-body" class="disk-body"><div class="empty">Reading disk usage…</div></div>`, (body) => {
    const el = $("#disk-body", body);
    const load = async (dir) => {
      el.innerHTML = `<div class="empty">Reading <span class="mono">${esc(dir)}</span>… large folders can take up to a minute.</div>`;
      let d;
      try {
        d = await api("GET", `/api/servers/${encodeURIComponent(serverId)}/disk?path=${encodeURIComponent(dir)}`);
      } catch (err) {
        el.innerHTML = `<div class="error-note">${esc(err.message)}</div><div class="form-actions"><button class="btn" data-disk-go="/">Back to /</button></div>`;
        return;
      }
      const df = d.df;
      const pct = df ? Math.round((df.usedKb / df.sizeKb) * 100) : null;
      const lvl = level(pct);
      const max = Math.max(1, ...d.entries.map((e) => e.kb));
      const parent = d.path === "/" ? null : d.path.replace(/\/+$/, "").replace(/\/[^/]+$/, "") || "/";
      el.innerHTML = `
        ${df ? `<div class="disk-summary">
          <div><div class="muted small">Filesystem <span class="mono">${esc(df.mount)}</span></div>
            <div class="disk-big">${fmtKb(df.availKb)} <span class="muted small">free of ${fmtKb(df.sizeKb)}</span></div></div>
          <div style="flex:1">${meterBar(pct, lvl, "Disk used")}</div>
          <div class="nowrap"><strong>${pct}%</strong> used ${levelTag(lvl)}</div></div>` : ""}
        <div class="disk-path">
          ${parent ? `<button class="btn sm" data-disk-go="${esc(parent)}">${icon("up")}Up</button>` : ""}
          <span class="mono">${esc(d.path)}</span><span class="muted small">${d.total != null ? `${fmtKb(d.total)} in total` : ""}</span></div>
        <div class="disk-list">${d.entries.length ? d.entries.map((e) => `
          <button class="disk-row" data-disk-go="${esc(e.path)}" title="Open ${esc(e.path)}">
            <span class="mono ellipsis">${esc(e.path.slice(d.path.replace(/\/+$/, "").length + 1) || e.path)}</span>
            <span class="disk-bar"><span style="width:${Math.max(1, (e.kb / max) * 100)}%"></span></span>
            <span class="mono small">${fmtKb(e.kb)}</span></button>`).join("") : `<div class="empty">No subfolders, or no permission to read them.</div>`}</div>
        <div class="muted small" style="margin-top:6px">Sizes only count this filesystem. Folders the server user can't read show as smaller than they are.</div>
        <h4 class="disk-h">Free up space</h4>
        ${d.tasks.length ? `<div class="disk-tasks">${d.tasks.map((t) => `
          <div class="disk-task"><div style="min-width:0"><strong>${esc(t.label)}</strong><div class="muted small">${esc(t.description)}</div></div>
            <button class="btn sm" data-disk-task="${esc(t.id)}" data-label="${esc(t.label)}">Run</button></div>`).join("")}</div>`
          : `<div class="muted small">No known cleanup tools (npm, pm2, docker, journalctl, apt-get) found for this user.</div>`}
        <pre class="disk-out" id="disk-out" hidden></pre>`;
    };
    el.addEventListener("click", async (e) => {
      const go = e.target.closest("[data-disk-go]");
      if (go) return load(go.dataset.diskGo);
      const taskBtn = e.target.closest("[data-disk-task]");
      if (!taskBtn) return;
      // Two clicks: the first arms the button (this dialog is the modal, so no confirm dialog).
      if (!taskBtn.classList.contains("danger")) {
        $$("[data-disk-task]", el).forEach((b) => { b.classList.toggle("danger", false); b.textContent = "Run"; });
        taskBtn.classList.add("danger");
        taskBtn.textContent = "Click again to run";
        return;
      }
      taskBtn.classList.toggle("danger", false);
      taskBtn.disabled = true;
      taskBtn.textContent = "Running…";
      const out = $("#disk-out", el);
      try {
        const r = await api("POST", `/api/servers/${encodeURIComponent(serverId)}/cleanup`, { task: taskBtn.dataset.diskTask });
        out.hidden = false;
        out.textContent = r.output || "(no output)";
        toast(r.ok ? `${r.task}: freed ${fmtKb(r.freedKb)}` : `${r.task} failed`, r.ok ? "success" : "error");
        if (r.ok) setTimeout(() => load($(".disk-path .mono", el)?.textContent || "/"), 400);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        taskBtn.disabled = false;
        taskBtn.textContent = "Run";
      }
    });
    $("#modal .modal").classList.add("wide");
    load(startPath || "/");
    return () => {
      $("#modal .modal").classList.toggle("wide", false);
      if (location.hash.includes("disk=")) history.replaceState(null, "", "#/servers");
    };
  });
}

/* ===================== drawer ===================== */
const drawer = { runId: null, log: null };

async function updateDrawer() {
  const id = state.route.run;
  const el = $("#drawer");
  if (!id) {
    if (drawer.runId) {
      drawer.log?.destroy();
      drawer.log = null;
      drawer.runId = null;
      el.classList.remove("open");
      el.setAttribute("aria-hidden", "true");
      $("#drawer-scrim").hidden = true;
    }
    return;
  }

  let run = runs().find((r) => r.id === id);
  if (!run) {
    try {
      run = await api("GET", `/api/deploys/${id}?offset=999999999`);
    } catch {
      toast(`Run #${id} not found (it may have been removed by the history limit)`, "error");
      closeDrawer();
      return;
    }
  }
  if (state.route.run !== id) return;

  const { title } = prSummary(run);
  $("#drawer-badge").innerHTML = `${badge(run.status)} <span class="mono faint">#${run.id}</span>`;
  $("#drawer-title").innerHTML = title;

  const targetExists = Boolean(targetById(run.targetId));
  $("#drawer-actions").innerHTML = [
    run.status === "running"
      ? `<button class="btn danger" data-action="cancel" data-id="${run.id}">${icon("stop")}Cancel deploy</button>`
      : `<button class="btn primary" data-action="rerun" data-id="${run.id}" ${targetExists ? "" : `disabled title="Target was deleted"`}>${icon("rerun")}Rerun</button>`,
    run.status !== "running" && run.commit && targetExists ? `<button class="btn" data-action="redeploy-commit" data-id="${run.id}" title="Deploy commit ${esc(run.commit.slice(0, 10))} again">${icon("rerun")}Redeploy this commit</button>` : "",
    run.status !== "running" && run.previousCommit && run.previousCommit !== run.commit && targetExists ? `<button class="btn" data-action="rollback" data-id="${run.id}" title="Deploy ${esc(run.previousCommit.slice(0, 10))}, the commit live before this run">${icon("undo")}Roll back to before this</button>` : "",
    `<a class="btn" href="/api/deploys/${run.id}/log">${icon("download")}Download log</a>`,
    `<button class="btn ghost" data-action="copy-link" data-id="${run.id}">${icon("copy")}Copy link</button>`,
    run.pr?.url ? `<a class="btn ghost" href="${esc(run.pr.url)}" target="_blank" rel="noopener">${icon("external")}Open PR</a>` : "",
  ].join("");

  const pr = run.pr || {};
  const field = (label, value, wide = false) => `<div${wide ? ` class="wide"` : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  const dur = run.status === "running"
    ? `<span data-elapsed="${esc(run.startedAt)}">${fmtDur(now() - new Date(run.startedAt))}</span>`
    : fmtDur(runDuration(run));
  const wait = run.queuedAt ? new Date(run.startedAt) - new Date(run.queuedAt) : null;
  $("#drawer-meta").innerHTML = [
    field("Environment", envLabel(run)),
    field("Server", run.serverId ? serverChip(run.serverId) : "—"),
    field("Source", esc(SOURCE_LABEL[run.source] || run.source) + (run.rerunOf ? ` of <a href="${runHref(run.rerunOf)}">#${esc(run.rerunOf)}</a>` : "")),
    field("Requested by", esc(pr.author || run.requestedBy || "—")),
    field("Exit code", run.exitCode ?? "—"),
    field("Branches", pr.sourceBranch || pr.destBranch ? `<span class="chip">${esc(pr.sourceBranch || "?")} → ${esc(pr.destBranch || "?")}</span>` : "—", true),
    field("Repository", esc(pr.repoSlug || "—")),
    field("Merge commit", pr.mergeCommit ? `<span class="mono">${esc(String(pr.mergeCommit).slice(0, 10))}</span>` : "—"),
    field("Deployed commit", run.commit ? `<span class="mono" title="${esc(run.commit)}">${esc(run.commit.slice(0, 10))}</span> <span class="muted small">${esc(run.commitSubject || "")}</span>` : "—", true),
    field("Commit before", run.previousCommit ? `<span class="mono" title="${esc(run.previousCommit)}">${esc(run.previousCommit.slice(0, 10))}</span>${run.previousCommit === run.commit ? ` <span class="muted small">(unchanged)</span>` : ""}` : "—"),
    field("Health check", run.health === "ok" ? `<span class="result-ok">Passed</span>` : run.health === "failed" ? `<span class="result-bad">Failed</span>` : "—"),
    run.ref ? field("Requested ref", `<span class="mono">${esc(run.ref)}</span>`) : "",
    run.rollbackOf ? field("Rollback of", `<a href="${runHref(run.rollbackOf)}">#${esc(run.rollbackOf)}</a>`) : "",
    field("Started", esc(fmtTime(run.startedAt))),
    field("Duration", dur),
    field("Waited in queue", wait != null && wait >= 0 ? fmtDur(wait) : "—"),
    field("Trigger", esc(run.trigger)),
    run.error ? `<div class="wide" style="grid-column:1/-1"><div class="error-note">${esc(run.error)}</div></div>` : "",
  ].join("");

  if (drawer.runId !== id) {
    drawer.log?.destroy();
    drawer.runId = id;
    drawer.log = new LogView($("#drawer-log"), id);
    el.classList.add("open");
    el.setAttribute("aria-hidden", "false");
    $("#drawer-scrim").hidden = false;
  } else if (run.status !== "running") {
    // Pick up any final lines written after the last live event.
    const entry = state.logs.get(id);
    if (entry && entry.loaded && entry.lines.length < run.lineCount && !entry.loading) entry.loading = fetchLog(id, entry);
  }
}

function openRun(id) {
  location.hash = runHref(id);
}

function closeDrawer() {
  const params = String(state.route.params || "");
  location.hash = `#/${state.route.view}${params ? `?${params}` : ""}`;
}

/* ===================== update loop ===================== */
function updateAll() {
  if (!state.data) return;
  if (!mounted) { onRoute(); return; }
  updateChrome();
  views[mounted].update();
  updateDrawer();
}

function tickProgress() {
  for (const bar of $$(".progress[data-start]")) {
    const expected = Number(bar.dataset.expected);
    if (!expected) continue;
    const pct = Math.min(97, ((now() - new Date(bar.dataset.start)) / expected) * 100);
    bar.firstElementChild.style.width = `${pct}%`;
  }
}

setInterval(() => {
  for (const el of $$("[data-elapsed]")) el.textContent = fmtDur(now() - new Date(el.dataset.elapsed));
  for (const el of $$("[data-ago]")) el.textContent = ago(el.dataset.ago);
  tickProgress();
  // Fallback polling when the live stream is down, plus a slow safety refresh.
  if (!state.connected || Date.now() - state.lastRefresh > 30000) refresh();
  if ((mounted === "overview" || mounted === "server") && !document.hidden) loadSystem();
}, 1000);

/* ===================== live events ===================== */
function connect() {
  const es = new EventSource("/api/events");
  es.onopen = () => { setConn(true); refresh(); };

  const finished = (type) => (ev) => {
    if (!ev.data) return;
    const run = JSON.parse(ev.data);
    scheduleRefresh();
    const label = type === "complete" ? "succeeded" : type === "cancelled" ? "was cancelled" : run.status === "timeout" ? "timed out" : "failed";
    toast(`${run.targetName}: deploy #${run.id} ${label}`, type === "complete" ? "success" : type === "cancelled" ? "" : "error");
    if (state.notify && document.hidden && "Notification" in window && Notification.permission === "granted") {
      const n = new Notification(`Deploy ${label}: ${run.targetName}`, { body: run.pr?.title || run.trigger, tag: `deploy-${run.id}` });
      n.onclick = () => { window.focus(); openRun(run.id); };
    }
  };

  es.addEventListener("start", (ev) => {
    const run = JSON.parse(ev.data);
    toast(`${run.targetName}: deploy #${run.id} started`);
    scheduleRefresh();
  });
  es.addEventListener("complete", finished("complete"));
  es.addEventListener("cancelled", finished("cancelled"));
  // "error" is both a deploy event (has data) and EventSource's connection error (no data).
  es.addEventListener("error", (ev) => {
    if (ev.data) return finished("error")(ev);
    setConn(false);
  });
  es.addEventListener("alert", (ev) => {
    const a = JSON.parse(ev.data);
    toast(`Server alert: ${a.label} at ${Math.round(a.pct)}%`, "error");
    loadSystem(true);
  });
  es.addEventListener("queue", scheduleRefresh);
  es.addEventListener("state", () => {
    scheduleRefresh();
    views[mounted]?.onState?.();
  });
  es.addEventListener("log", (ev) => onLogEvent(JSON.parse(ev.data)));
}

/* ===================== modals ===================== */
let modalCleanup = null;

function openModal(title, html, onMount) {
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = html;
  $("#modal").hidden = false;
  modalCleanup = onMount?.($("#modal-body")) || null;
  setTimeout(() => $("#modal-body").querySelector("input, select, textarea, button")?.focus(), 30);
}

function closeModal() {
  $("#modal").hidden = true;
  $("#modal-body").innerHTML = "";
  if (typeof modalCleanup === "function") modalCleanup();
  modalCleanup = null;
}

function confirmDialog(message, { confirmLabel = "Confirm", danger = false } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    openModal("Please confirm", `
      <p style="margin-top:0">${message}</p>
      <div class="form-actions">
        <button class="btn" data-answer="no">Cancel</button>
        <button class="btn ${danger ? "danger" : "primary"}" data-answer="yes">${esc(confirmLabel)}</button>
      </div>`, (body) => {
      body.addEventListener("click", (e) => {
        const answer = e.target.closest("[data-answer]")?.dataset.answer;
        if (!answer) return;
        answered = true;
        closeModal();
        resolve(answer === "yes");
      });
      return () => { if (!answered) resolve(false); };
    });
  });
}

function envToText(env) {
  return Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join("\n");
}

function textToEnv(text) {
  const env = {};
  text.split("\n").forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) throw new Error(`Env line ${i + 1}: expected KEY=VALUE`);
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  });
  return env;
}

// DEPLOY_REF is set for rollbacks and "deploy this commit"; otherwise deploy the branch head.
const COMMANDS_TEMPLATE = `git fetch --prune origin
git reset --hard "\${DEPLOY_REF:-origin/\${DEPLOY_DEST_BRANCH:-main}}"
npm ci
npm run build
pm2 restart my-app`;

function targetForm(target, presetProjectId) {
  const d = state.data;
  const t = target || {
    name: "", description: "", projectId: presetProjectId || d.projects[0]?.id, serverId: "local", mode: "commands",
    repoSlug: "", branch: "", scriptPath: "", workDir: "", commands: COMMANDS_TEMPLATE,
    stopOnError: true, echoCommands: true, timeoutMin: 30, enabled: true, autoDeploy: true, env: {},
    repoDir: "", healthUrl: "", healthTimeoutSec: 60, autoRollback: false,
  };
  openModal(target ? `Edit ${target.name}` : "New environment", `
    <form class="form" id="target-form" novalidate>
      <div class="form-row">
        <div class="field"><label for="t-project">Project</label><select id="t-project">${d.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === t.projectId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
        <div class="field"><label for="t-name">Environment name</label><input type="text" id="t-name" maxlength="60" value="${esc(t.name)}" placeholder="Production" /></div>
      </div>
      <div class="form-row">
        <div class="field"><label for="t-server">Server</label><select id="t-server">${d.servers.map((s) => `<option value="${esc(s.id)}" ${s.id === t.serverId ? "selected" : ""}>${esc(s.name)}${s.type === "ssh" ? ` (${esc(s.user)}@${esc(s.host)})` : ""}</option>`).join("")}</select>
          <span class="hint"><a href="#/servers" data-close>Manage servers</a></span></div>
        <div class="field"><label for="t-branch">Branch</label><input type="text" id="t-branch" value="${esc(t.branch)}" placeholder="main" />
          <span class="hint">Deploy when a PR merges into this branch. <span class="mono">*</span> is a wildcard.</span></div>
      </div>
      <div class="field"><label>How to deploy</label><div class="seg" role="radiogroup">
        <label><input type="radio" name="t-mode" value="commands" ${t.mode === "commands" ? "checked" : ""} />Run commands</label>
        <label><input type="radio" name="t-mode" value="script" ${t.mode === "script" ? "checked" : ""} />Run a script file</label></div></div>
      <div id="t-mode-commands">
        <div class="field"><label for="t-workdir">Working folder</label><input type="text" id="t-workdir" class="mono" value="${esc(t.workDir)}" placeholder="/var/www/html/my-app" />
          <span class="hint">Absolute path on the selected server. Commands start in this folder.</span></div>
        <div class="field" style="margin-top:12px"><label for="t-commands">Commands</label>
          <textarea id="t-commands" rows="7" spellcheck="false">${esc(t.commands)}</textarea>
          <span class="hint">Bash, one command per line. Runs as the server's SSH user (or this dashboard's user locally).</span></div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:10px">
          <label class="check"><input type="checkbox" id="t-stop" ${t.stopOnError ? "checked" : ""} />Stop at the first failing command</label>
          <label class="check"><input type="checkbox" id="t-echo" ${t.echoCommands ? "checked" : ""} />Show each command in the log</label>
        </div>
      </div>
      <div id="t-mode-script">
        <div class="field"><label for="t-script">Script file</label><input type="text" id="t-script" class="mono" value="${esc(t.scriptPath)}" placeholder="/var/www/html/app/deploy.sh" />
          <span class="hint">Absolute path on the selected server, run with bash from its folder. On this server it must be inside ${esc(d.scriptRoots.join(", "))}.</span></div>
      </div>
      <div class="form-row">
        <div class="field"><label for="t-repo">Repository override <span class="muted">(optional)</span></label><input type="text" id="t-repo" class="mono" value="${esc(t.repoSlug)}" placeholder="uses the project's repository" /></div>
        <div class="field"><label for="t-timeout">Timeout (minutes)</label><input type="number" id="t-timeout" min="0" max="1440" value="${esc(t.timeoutMin)}" />
          <span class="hint">0 = no timeout.</span></div>
      </div>
      <fieldset class="fieldset"><legend>Release tracking &amp; safety</legend>
        <div class="form-row">
          <div class="field"><label for="t-repodir">Git folder <span class="muted">(optional)</span></label><input type="text" id="t-repodir" class="mono" value="${esc(t.repoDir || "")}" placeholder="same as working folder" />
            <span class="hint">The app's git checkout on the server. Each run records the commit before and after, so you can roll back.</span></div>
          <div class="field"><label for="t-health">Health check URL <span class="muted">(optional)</span></label><input type="text" id="t-health" class="mono" value="${esc(t.healthUrl || "")}" placeholder="http://localhost:3000/health" />
            <span class="hint">Checked from the server after the deploy. Must answer 2xx/3xx, or the deploy is marked failed.</span></div>
        </div>
        <div class="form-row">
          <div class="field"><label for="t-health-wait">Health check wait (seconds)</label><input type="number" id="t-health-wait" min="5" max="600" value="${esc(t.healthTimeoutSec ?? 60)}" /></div>
          <div class="field" style="justify-content:flex-end"><label class="switch"><input type="checkbox" id="t-rollback" ${t.autoRollback ? "checked" : ""} /><span class="track"></span>Roll back automatically when a deploy fails</label>
            <span class="hint">Redeploys the previous commit with <span class="mono">DEPLOY_REF</span> set. Your commands or script must check out <span class="mono">$DEPLOY_REF</span> when it is set. <a href="#" data-action="insert-template">Insert an example</a>.</span></div>
        </div>
      </fieldset>
      <div class="field"><label for="t-desc">Description</label><input type="text" id="t-desc" maxlength="200" value="${esc(t.description)}" placeholder="Optional" /></div>
      <div class="field"><label for="t-env">Environment variables</label>
        <textarea id="t-env" rows="3" placeholder="NODE_ENV=production">${esc(envToText(t.env))}</textarea>
        <span class="hint">One KEY=VALUE per line. Deploys also get DEPLOY_RUN_ID, DEPLOY_PROJECT, DEPLOY_TARGET, DEPLOY_SERVER, DEPLOY_PR_ID, DEPLOY_SOURCE_BRANCH, DEPLOY_DEST_BRANCH, DEPLOY_REPO, DEPLOY_COMMIT, DEPLOY_REF (commit to check out for rollbacks and pinned deploys, else empty), DEPLOY_ROLLBACK (1 for rollbacks).</span></div>
      <div style="display:flex;gap:22px;flex-wrap:wrap">
        <label class="switch"><input type="checkbox" id="t-enabled" ${t.enabled ? "checked" : ""} /><span class="track"></span>Enabled</label>
        <label class="switch"><input type="checkbox" id="t-auto" ${t.autoDeploy ? "checked" : ""} /><span class="track"></span>Deploy automatically on merge</label>
      </div>
      <div class="form-error" id="t-error" hidden></div>
      <div class="form-actions">
        <button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${target ? "Save changes" : "Create environment"}</button>
      </div>
    </form>`, (body) => {
    const mode = () => $("input[name=t-mode]:checked", body).value;
    const syncMode = () => {
      $("#t-mode-commands", body).hidden = mode() !== "commands";
      $("#t-mode-script", body).hidden = mode() !== "script";
    };
    $$("input[name=t-mode]", body).forEach((r) => r.addEventListener("change", syncMode));
    syncMode();
    $("[data-action=insert-template]", body).addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      $$("input[name=t-mode]", body).find((r) => r.value === "commands").checked = true;
      syncMode();
      const ta = $("#t-commands", body);
      if (!ta.value.includes("DEPLOY_REF")) {
        const old = ta.value.trim();
        ta.value = COMMANDS_TEMPLATE + (old ? "\n# previous commands:\n" + old.split("\n").map((l) => "# " + l).join("\n") : "");
      }
      ta.focus();
    });
    $("#t-commands", body).addEventListener("keydown", (e) => {
      if (e.key !== "Tab") return;
      e.preventDefault();
      e.target.setRangeText("  ", e.target.selectionStart, e.target.selectionEnd, "end");
    });

    $("#target-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("#t-error", body);
      errEl.hidden = true;
      try {
        const payload = {
          projectId: $("#t-project", body).value,
          serverId: $("#t-server", body).value,
          name: $("#t-name", body).value,
          description: $("#t-desc", body).value,
          repoSlug: $("#t-repo", body).value,
          branch: $("#t-branch", body).value,
          mode: mode(),
          scriptPath: $("#t-script", body).value,
          workDir: $("#t-workdir", body).value,
          commands: $("#t-commands", body).value,
          stopOnError: $("#t-stop", body).checked,
          echoCommands: $("#t-echo", body).checked,
          timeoutMin: Number($("#t-timeout", body).value),
          enabled: $("#t-enabled", body).checked,
          autoDeploy: $("#t-auto", body).checked,
          env: textToEnv($("#t-env", body).value),
          repoDir: $("#t-repodir", body).value,
          healthUrl: $("#t-health", body).value,
          healthTimeoutSec: Number($("#t-health-wait", body).value),
          autoRollback: $("#t-rollback", body).checked,
        };
        if (target) await api("PUT", `/api/targets/${encodeURIComponent(target.id)}`, payload);
        else await api("POST", "/api/targets", payload);
        closeModal();
        toast(target ? "Environment saved" : "Environment created", "success");
        refresh();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    });
  });
}

function deployDialog(preselect) {
  const list = state.data.targets.filter((t) => t.enabled);
  if (!list.length) return toast("No enabled environments. Add or enable one under Projects.", "error");
  const ahead = state.data.queue.length + state.data.running.length;
  openModal("Queue a deploy", `
    <form class="form" id="deploy-form">
      <div class="field"><label for="d-target">Environment</label>
        <select id="d-target">${state.data.projects.map((p) => {
          const envs = list.filter((t) => t.projectId === p.id);
          return envs.length ? `<optgroup label="${esc(p.name)}">${envs.map((t) => `<option value="${esc(t.id)}" ${t.id === preselect ? "selected" : ""}>${esc(t.name)} — ${esc(t.branch)} on ${esc(t.serverName)}</option>`).join("")}</optgroup>` : "";
        }).join("")}</select></div>
      <div class="field"><label for="d-note">Note</label><input type="text" id="d-note" maxlength="120" placeholder="Why are you deploying? (optional)" /></div>
      <div class="field"><label for="d-ref">Branch, tag or commit <span class="muted">(optional)</span></label><input type="text" id="d-ref" class="mono" maxlength="100" placeholder="leave blank for the latest" />
        <span class="hint">Passed to the deploy as <span class="mono">DEPLOY_REF</span>. Only works if the environment's commands use it.</span></div>
      <p class="muted small" style="margin:0">${ahead ? `${ahead} deploy(s) ahead of this one.` : "Starts immediately."}${state.data.paused ? " The queue is paused." : ""}</p>
      <div class="form-error" id="d-error" hidden></div>
      <div class="form-actions"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${icon("play")}Queue deploy</button></div>
    </form>`, (body) => {
    $("#deploy-form", body).addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const id = $("#d-target", body).value;
        const res = await api("POST", `/api/targets/${encodeURIComponent(id)}/deploy`, { note: $("#d-note", body).value, ref: $("#d-ref", body).value });
        closeModal();
        toast(`Deploy queued (position ${res.position})`, "success");
        refresh();
      } catch (err) {
        $("#d-error", body).textContent = err.message;
        $("#d-error", body).hidden = false;
      }
    });
  });
}

async function saveSettings(patch, message) {
  try {
    await api("PUT", "/api/settings", patch);
    toast(message, "success");
    refresh();
  } catch (err) { toast(err.message, "error"); }
}

async function setPaused(paused) {
  try {
    await api("POST", paused ? "/api/queue/pause" : "/api/queue/resume");
    toast(paused ? "Queue paused" : "Queue resumed", "success");
    refresh();
  } catch (err) { toast(err.message, "error"); }
}

/* ===================== actions ===================== */
const actions = {
  async rerun(id) {
    const run = runs().find((r) => r.id === id);
    const res = await api("POST", `/api/deploys/${id}/rerun`);
    toast(`Rerun of #${id}${run ? ` (${run.targetName})` : ""} queued at position ${res.position}`, "success");
  },
  async cancel(id) {
    if (!await confirmDialog(`Stop deploy <strong>#${id}</strong>? The script and everything it started will be terminated.`, { confirmLabel: "Stop deploy", danger: true })) return;
    await api("POST", `/api/deploys/${id}/cancel`);
    toast("Stopping deploy…");
  },
  async dequeue(jobId) {
    if (!await confirmDialog("Remove this deploy from the queue? It will not run.", { confirmLabel: "Remove", danger: true })) return;
    await api("DELETE", `/api/queue/${encodeURIComponent(jobId)}`);
    toast("Removed from queue");
  },
  async prioritize(jobId) {
    await api("POST", `/api/queue/${encodeURIComponent(jobId)}/prioritize`);
    toast("Moved to front of queue");
  },
  "new-target"(projectId) { targetForm(null, typeof projectId === "string" ? projectId : undefined); },
  "new-project"() { projectForm(null); },
  "new-user"() { userForm(null); },
  "edit-user"(id) { userForm(state.users.find((u) => u.id === id)); },
  async "delete-user"(id) {
    const u = state.users.find((x) => x.id === id);
    if (!await confirmDialog(`Delete user <strong>${esc(u?.username)}</strong>? They are signed out immediately.`, { confirmLabel: "Delete user", danger: true })) return;
    await api("DELETE", `/api/users/${encodeURIComponent(id)}`);
    toast("User deleted");
    views.users.load();
  },
  "change-password"() { passwordForm(); },
  "disk-clean"(id, btn) { diskDialog(id, btn?.dataset.path || "/"); },
  async "redeploy-commit"(id) {
    const run = state.data.history.find((r) => r.id === Number(id));
    if (!await confirmDialog(`Deploy commit <span class="mono">${esc(run?.commit?.slice(0, 10))}</span> to <strong>${esc(run?.targetName)}</strong> again?`, { confirmLabel: "Redeploy" })) return;
    const res = await api("POST", `/api/deploys/${id}/deploy-commit`, { which: "commit" });
    toast(`Redeploy queued (position ${res.position})`, "success");
  },
  async rollback(id) {
    const run = state.data.history.find((r) => r.id === Number(id));
    if (!await confirmDialog(`Roll <strong>${esc(run?.targetName)}</strong> back to <span class="mono">${esc(run?.previousCommit?.slice(0, 10))}</span>, the commit that was live before run #${esc(id)}? It goes to the front of the queue.`, { confirmLabel: "Roll back", danger: true })) return;
    const res = await api("POST", `/api/deploys/${id}/deploy-commit`, { which: "previous" });
    toast(`Rollback queued (position ${res.position})`, "success");
  },
  async logout() {
    await api("POST", "/api/auth/logout").catch(() => {});
    location.href = "/login";
  },
  "edit-project"(id) { projectForm(projectById(id)); },
  async "delete-project"(id) {
    const p = projectById(id);
    if (!await confirmDialog(`Delete project <strong>${esc(p?.name)}</strong>? Past deploys and logs are kept.`, { confirmLabel: "Delete project", danger: true })) return;
    await api("DELETE", `/api/projects/${encodeURIComponent(id)}`);
    toast("Project deleted");
    if (state.route.view === "project") location.hash = "#/projects";
  },
  "new-server"() { serverForm(null); },
  "edit-server"(id) { serverForm(serverById(id)); },
  async "delete-server"(id) {
    const s = serverById(id);
    if (!await confirmDialog(`Delete server <strong>${esc(s?.name)}</strong>?`, { confirmLabel: "Delete server", danger: true })) return;
    await api("DELETE", `/api/servers/${encodeURIComponent(id)}`);
    toast("Server deleted");
  },
  async "check-server"(id) {
    views.servers.checking.add(id);
    if (mounted === "servers") views.servers.update();
    try {
      const r = await api("POST", `/api/servers/${encodeURIComponent(id)}/check`);
      toast(r.ok ? `${serverById(id)?.name}: reachable (${r.latencyMs} ms)` : `${serverById(id)?.name}: ${r.error}`, r.ok ? "success" : "error");
    } finally {
      views.servers.checking.delete(id);
    }
  },
  async "gen-key"() {
    await api("POST", "/api/ssh-key");
    toast("Deploy key generated", "success");
  },
  async "copy-key"() {
    await navigator.clipboard.writeText(state.data.sshPublicKey);
    toast("Public key copied");
  },
  async "copy-key-cmd"() {
    await navigator.clipboard.writeText(`mkdir -p ~/.ssh && echo '${state.data.sshPublicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`);
    toast("Command copied");
  },
  "edit-target"(id) { targetForm(targetById(id)); },
  "deploy-target"(id) { deployDialog(id); },
  async "delete-target"(id) {
    const t = targetById(id);
    if (!await confirmDialog(`Delete environment <strong>${esc(t?.name)}</strong>? Its queued deploys are removed. Past deploys and logs are kept.`, { confirmLabel: "Delete environment", danger: true })) return;
    await api("DELETE", `/api/targets/${encodeURIComponent(id)}`);
    toast("Environment deleted");
  },
  async "toggle-target"(id, el) {
    try {
      await api("PUT", `/api/targets/${encodeURIComponent(id)}`, { enabled: el.checked });
      toast(el.checked ? "Environment enabled" : "Environment disabled", "success");
    } catch (err) {
      el.checked = !el.checked;
      throw err;
    }
  },
  "new-channel"() { channelForm(null); },
  "edit-channel"(id) { channelForm(state.channels.find((c) => c.id === id)); },
  async "test-channel"(id) { await testChannel(id); },
  async "delete-channel"(id) {
    const ch = state.channels.find((c) => c.id === id);
    if (!await confirmDialog(`Delete notification channel <strong>${esc(ch?.name)}</strong>?`, { confirmLabel: "Delete", danger: true })) return;
    await api("DELETE", `/api/notifications/${encodeURIComponent(id)}`);
    toast("Channel deleted");
    loadChannels();
  },
  async "toggle-channel"(id, el) {
    try {
      await api("PUT", `/api/notifications/${encodeURIComponent(id)}`, { enabled: el.checked });
      toast(el.checked ? "Channel enabled" : "Channel disabled", "success");
      loadChannels();
    } catch (err) {
      el.checked = !el.checked;
      throw err;
    }
  },
  async "copy-link"(id) {
    const url = `${location.origin}${location.pathname}#/deployments?run=${id}`;
    await navigator.clipboard.writeText(url);
    toast("Link copied");
  },
};

async function runAction(el) {
  const name = el.dataset.action;
  const raw = el.dataset.id;
  // Only deploy runs have numeric ids; project/server/environment ids are strings.
  const id = ["rerun", "cancel", "copy-link"].includes(name) ? Number(raw) : raw;
  if (el.tagName === "BUTTON") el.disabled = true;
  try {
    await actions[name](id, el);
    refresh();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    if (el.tagName === "BUTTON") el.disabled = false;
  }
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-close]")) { closeModal(); return; }
  if (e.target.closest("[data-stop]")) return; // links inside rows (download)
  const actionEl = e.target.closest("[data-action]");
  if (actionEl && actionEl.type !== "checkbox") {
    e.preventDefault();
    e.stopPropagation();
    runAction(actionEl);
    return;
  }
  const row = e.target.closest("tr[data-run]");
  if (row && !e.target.closest("a, button, input")) openRun(Number(row.dataset.run));
});

document.addEventListener("change", (e) => {
  if (e.target.matches('input[type=checkbox][data-action]')) runAction(e.target);
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#modal").hidden) closeModal();
  else if (state.route.run) closeDrawer();
});

$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
$("#drawer-close").addEventListener("click", closeDrawer);
$("#drawer-scrim").addEventListener("click", closeDrawer);
$("#btn-deploy").addEventListener("click", () => deployDialog());
$("#btn-pause").addEventListener("click", () => setPaused(!state.data?.paused));
window.addEventListener("hashchange", onRoute);

/* ===================== start ===================== */
state.route = parseRoute();
refresh().then(() => { onRoute(); loadChannels(); });
connect();
