import "dotenv/config";
import express from "express";
import { timingSafeEqual } from "crypto";
import fs from "fs";
import path from "path";
import { DeployHistory } from "./history.js";
import { Users, Sessions, LoginLimiter, authenticate, need, sessionCookie, sessionToken, SESSION_MAX_AGE_SEC } from "./auth.js";
import { DeployEvents } from "./events.js";
import { Targets } from "./targets.js";
import { DeployQueue } from "./queue.js";
import { Settings, Audit } from "./store.js";
import { log } from "./logger.js";
import { SystemMonitor } from "./system.js";
import { Notifier } from "./notify.js";
import { Projects } from "./projects.js";
import { Servers } from "./servers.js";

const PORT = process.env.PORT || 4000;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const TARGET_BRANCH = process.env.TARGET_BRANCH || "development";
const REPO_SLUG = process.env.REPO_SLUG || "";
const DEPLOY_SCRIPT = process.env.DEPLOY_SCRIPT_PATH ||
  "/var/www/html/deploy-mes/mes/deploy-local.sh";
const HISTORY_FILE = path.join(process.cwd(), "deploy-history.json");
const HISTORY_LIMIT = Number(process.env.HISTORY_LIMIT) || 50;
const DASHBOARD_USER = process.env.DASHBOARD_USER;
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD;
const EVENTS_TOKEN = process.env.EVENTS_TOKEN;
// Deploy scripts set from the dashboard must live under one of these folders.
const SCRIPT_ROOTS = (process.env.SCRIPT_ROOTS || "/var/www/html")
  .split(",").map((s) => s.trim()).filter(Boolean);
const DATA_DIR = path.join(process.cwd(), "data");
const STARTED_AT = new Date().toISOString();

if (!WEBHOOK_SECRET) {
  console.error("WEBHOOK_SECRET env var not set. Refusing to start.");
  process.exit(1);
}

if (!fs.existsSync(DEPLOY_SCRIPT)) {
  console.warn(`DEPLOY_SCRIPT_PATH not found: ${DEPLOY_SCRIPT} — deploys to the default target will fail until it exists.`);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// Refuse to start if another instance is already running from this folder:
// two instances would overwrite each other's queue and history files.
const PID_FILE = path.join(DATA_DIR, "server.pid");
try {
  const otherPid = Number(fs.readFileSync(PID_FILE, "utf8"));
  if (otherPid && otherPid !== process.pid) {
    process.kill(otherPid, 0); // throws if that process is gone
    console.error(`Another instance (pid ${otherPid}) is running from ${process.cwd()}. Refusing to start.`);
    process.exit(1);
  }
} catch { /* no pid file, or the old process is gone */ }
fs.writeFileSync(PID_FILE, String(process.pid));
process.on("exit", () => {
  try {
    if (Number(fs.readFileSync(PID_FILE, "utf8")) === process.pid) fs.unlinkSync(PID_FILE);
  } catch { /* ignore */ }
});

const settings = new Settings(path.join(DATA_DIR, "settings.json"), {
  paused: false,
  historyLimit: HISTORY_LIMIT,
  publicUrl: "",
  alertCpu: 95,
  alertMem: 90,
  alertDisk: 90,
  maxParallel: 2,
});
const audit = new Audit(path.join(DATA_DIR, "audit.json"));
// Dashboard accounts; the .env DASHBOARD_USER/DASHBOARD_PASSWORD is the first admin.
const users = new Users(path.join(DATA_DIR, "users.json"), { username: DASHBOARD_USER, password: DASHBOARD_PASSWORD });
const sessions = new Sessions(path.join(DATA_DIR, "sessions.json"));
const loginLimiter = new LoginLimiter();
const protect = authenticate({ users, sessions });
const events = new DeployEvents();
const history = new DeployHistory(HISTORY_FILE, path.join(DATA_DIR, "logs"), () => settings.get().historyLimit);
// Projects group environments; servers are where environments deploy (local or SSH).
const projects = new Projects(path.join(DATA_DIR, "projects.json"), {
  id: "default",
  name: "Default",
  description: "Created on first start",
  repoSlug: REPO_SLUG,
  color: "#6d7cff",
});
const servers = new Servers(path.join(DATA_DIR, "servers.json"), DATA_DIR);
const targets = new Targets(path.join(DATA_DIR, "targets.json"), {
  id: "default",
  name: "Default",
  description: "Created from .env on first start",
  projectId: "default",
  serverId: "local",
  mode: "script",
  repoSlug: REPO_SLUG,
  branch: TARGET_BRANCH,
  scriptPath: DEPLOY_SCRIPT,
  timeoutMin: 60,
  enabled: true,
  autoDeploy: true,
  env: {},
}, SCRIPT_ROOTS, { getProject: (id) => projects.get(id), getServer: (id) => servers.get(id) });
const queue = new DeployQueue({
  file: path.join(DATA_DIR, "queue.json"),
  history,
  targets,
  servers,
  projects,
  settings,
  events,
  log,
});

// Telegram / Discord / custom webhook notifications for deploy events and server alerts.
const notifier = new Notifier({ file: path.join(DATA_DIR, "notifications.json"), events, settings, log });

// CPU / RAM / disk for the dashboard. Disks shown: "/" plus the filesystems
// holding the data folder and every local environment's folder.
const localFolders = () => targets.list
  .filter((t) => t.serverId === "local")
  .map((t) => (t.mode === "commands" ? t.workDir : path.dirname(t.scriptPath)));
const system = new SystemMonitor(() => [DATA_DIR, ...localFolders()], {
  getThresholds: () => {
    const s = settings.get();
    return { cpu: s.alertCpu, mem: s.alertMem, disk: s.alertDisk };
  },
  onAlert: (alert) => {
    log(`Server alert: ${alert.label} at ${alert.pct.toFixed(1)}% (threshold ${alert.threshold}%)`);
    events.emit("alert", alert);
    notifier.dispatch("server_alert", alert);
  },
});

const app = express();
app.set("trust proxy", "loopback");
app.use(express.json({ limit: "2mb" }));

function isValidSecret(candidate) {
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(WEBHOOK_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isValidEventsToken(candidate) {
  if (!EVENTS_TOKEN || !candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(EVENTS_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Basic Auth can't be sent by a browser EventSource, so /api/events accepts a
// ?token= query param (like /webhook/bitbucket) as well as Basic Auth.
function protectEvents(req, res, next) {
  if (isValidEventsToken(req.query.token)) return next();
  if (users.enabled) return protect(req, res, next);
  res.status(401).json({ error: "set EVENTS_TOKEN or DASHBOARD_USER/DASHBOARD_PASSWORD to use /api/events" });
}

// Browsers attach Basic Auth to cross-site form posts too. A custom header
// can't be sent cross-site without CORS, so requiring it blocks CSRF.
function requireAjax(req, res, next) {
  if (req.get("X-Requested-With") !== "dashboard") {
    return res.status(403).json({ error: "missing X-Requested-With: dashboard header" });
  }
  next();
}

function statePayload(req) {
  return {
    deploying: queue.deploying,
    current: queue.currentRun,
    running: queue.runningRuns(),
    paused: settings.get().paused,
    queue: queue.list(),
    history: history.list(),
    targets: targets.all(),
    projects: projects.all(),
    servers: servers.all(),
    sshPublicKey: servers.publicKey(),
    settings: settings.get(),
    scriptRoots: SCRIPT_ROOTS,
    eventsTokenSet: Boolean(EVENTS_TOKEN),
    user: req.user || null,
    serverTime: new Date().toISOString(),
    startedAt: STARTED_AT,
  };
}

function stateChanged() {
  events.emit("state", { at: new Date().toISOString() });
}

// Remember recent Bitbucket delivery IDs so retried deliveries don't deploy twice.
const seenDeliveries = new Set();
function isDuplicateDelivery(id) {
  if (!id) return false;
  if (seenDeliveries.has(id)) return true;
  seenDeliveries.add(id);
  if (seenDeliveries.size > 500) seenDeliveries.delete(seenDeliveries.values().next().value);
  return false;
}

app.get("/health", (req, res) => {
  res.json({ status: "ok", deploying: queue.deploying, running: queue.active.size, queued: queue.jobs.length, paused: settings.get().paused });
});

app.post("/webhook/bitbucket", (req, res) => {
  const token = req.query.token || req.get("X-Webhook-Token");
  if (!isValidSecret(token)) {
    log(`Rejected webhook: bad token from ${req.ip}`);
    return res.status(401).json({ error: "invalid token" });
  }

  const eventKey = req.get("X-Event-Key");
  if (eventKey !== "pullrequest:fulfilled") {
    return res.status(200).json({ ignored: true, reason: "not a merge event", eventKey });
  }

  const deliveryId = req.get("X-Request-UUID");
  if (isDuplicateDelivery(deliveryId)) {
    log(`Ignored duplicate webhook delivery ${deliveryId}`);
    return res.status(200).json({ ignored: true, reason: "duplicate delivery", deliveryId });
  }

  const pr = req.body?.pullrequest;
  const repoSlug = req.body?.repository?.full_name;
  const destBranch = pr?.destination?.branch?.name;

  const matches = targets.matching(repoSlug, destBranch);
  if (!matches.length) {
    const repoKnown = targets.all().some((t) => t.enabled && t.autoDeploy && (!t.effectiveRepo || t.effectiveRepo === repoSlug));
    const reason = repoKnown ? "branch mismatch" : "repo mismatch";
    return res.status(200).json({ ignored: true, reason, repoSlug, destBranch });
  }

  log(`PR #${pr?.id} "${pr?.title}" merged into ${destBranch} — queueing ${matches.length} deploy(s)`);
  const prInfo = {
    id: pr?.id,
    title: pr?.title,
    author: pr?.author?.display_name,
    sourceBranch: pr?.source?.branch?.name,
    destBranch,
    repoSlug,
    url: pr?.links?.html?.href,
    mergeCommit: pr?.merge_commit?.hash,
  };

  const queued = matches.map((target) => {
    const { job, position } = queue.enqueue({
      targetId: target.id,
      trigger: `PR #${pr?.id} merged into ${destBranch}`,
      pr: prInfo,
      source: "webhook",
      requestedBy: prInfo.author || null,
    });
    return { jobId: job.id, target: target.name, position };
  });

  res.status(202).json({ accepted: true, queued });
});

// SSE stream for the Chrome extension and the dashboard.
// Event types: start, complete, error, cancelled (run payload), plus
// queue, log and state for the dashboard.
app.get("/api/events", protectEvents, (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (EVENTS_TOKEN && req.query.token) {
    res.set("Access-Control-Allow-Origin", req.get("origin") || "*");
  }
  res.flushHeaders();

  const unsubscribe = events.subscribe((type, payload) => {
    res.write(`event: ${type}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  });

  const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

if (users.enabled) {
  app.get("/", (req, res) => res.redirect("/dashboard/"));

  // ---- sign in / out (no session needed) ----
  app.get("/login", (req, res) => res.sendFile(path.join(process.cwd(), "public", "login.html")));

  app.post("/api/auth/login", requireAjax, (req, res) => {
    const wait = loginLimiter.blocked(req.ip);
    if (wait) return res.status(429).json({ error: `Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} min.` });
    const user = users.authenticate(req.body?.username, req.body?.password);
    if (!user) {
      loginLimiter.fail(req.ip);
      log(`Failed sign-in for "${String(req.body?.username || "").slice(0, 40)}" from ${req.ip}`);
      return res.status(401).json({ error: "Wrong username or password" });
    }
    loginLimiter.reset(req.ip);
    const token = sessions.create(user.id, { ip: req.ip, ua: String(req.get("user-agent") || "").slice(0, 160) });
    users.touchLogin(user.id);
    audit.add(user.username, "sign in", req.ip);
    res.set("Set-Cookie", sessionCookie(req, token, SESSION_MAX_AGE_SEC));
    res.json({ ok: true, user: users.public(user.id) });
  });

  app.post("/api/auth/logout", requireAjax, (req, res) => {
    sessions.destroy(sessionToken(req));
    res.set("Set-Cookie", sessionCookie(req, "", 0));
    res.json({ ok: true });
  });
  app.use("/dashboard", protect, express.static(path.join(process.cwd(), "public")));

  const deployer = need("deployer");
  const admin = need("admin");

  const api = express.Router();
  api.use(protect);

  api.get("/status", (req, res) => {
    res.json(statePayload(req));
  });

  api.get("/system", (req, res) => {
    res.json(system.snapshot());
  });

  api.get("/deploys/:id", (req, res) => {
    const id = Number(req.params.id);
    const run = history.get(id);
    if (!run) return res.status(404).json({ error: "not found" });
    const offset = Math.max(0, Number(req.query.offset) || 0);
    res.json({ ...run, offset, lines: history.readLines(id, offset) });
  });

  api.get("/deploys/:id/log", (req, res) => {
    const id = Number(req.params.id);
    if (!history.get(id)) return res.status(404).json({ error: "not found" });
    res.type("text/plain");
    res.attachment(`deploy-${id}.log`);
    res.send(history.readLines(id).join("\n") + "\n");
  });

  api.post("/deploys/:id/rerun", requireAjax, deployer, (req, res) => {
    const run = history.get(Number(req.params.id));
    if (!run) return res.status(404).json({ error: "not found" });
    if (!targets.get(run.targetId)) return res.status(409).json({ error: `target "${run.targetName}" no longer exists` });
    const { job, position } = queue.enqueue({
      targetId: run.targetId,
      trigger: `Rerun: ${run.trigger.replace(/^Rerun: /, "")}`,
      pr: run.pr,
      source: "rerun",
      requestedBy: req.authUser,
      rerunOf: run.id,
      ref: run.ref || null,
    });
    audit.add(req.authUser, "rerun", `#${run.id} (${run.targetName})`);
    res.status(202).json({ queued: true, jobId: job.id, position });
  });

  // Deploy a run's commit again ("commit"), or the commit it replaced ("previous").
  api.post("/deploys/:id/deploy-commit", requireAjax, deployer, (req, res) => {
    const run = history.get(Number(req.params.id));
    if (!run) return res.status(404).json({ error: "not found" });
    const target = targets.get(run.targetId);
    if (!target) return res.status(409).json({ error: `target "${run.targetName}" no longer exists` });
    if (!target.enabled) return res.status(409).json({ error: "target is disabled" });
    const previous = req.body?.which === "previous";
    const sha = previous ? run.previousCommit : run.commit;
    if (!sha) return res.status(409).json({ error: previous ? "this run has no recorded starting commit" : "this run has no recorded commit" });
    const { job, position } = queue.enqueue({
      targetId: target.id,
      trigger: previous ? `Rollback to ${sha.slice(0, 10)} (before #${run.id})` : `Redeploy ${sha.slice(0, 10)} (from #${run.id})`,
      source: "manual",
      requestedBy: req.authUser,
      ref: sha,
      rollbackOf: previous ? run.id : null,
      front: previous,
    });
    audit.add(req.authUser, previous ? "rollback" : "redeploy commit", `${target.name} to ${sha.slice(0, 10)}`);
    res.status(202).json({ queued: true, jobId: job.id, position });
  });

  api.post("/deploys/:id/cancel", requireAjax, deployer, (req, res) => {
    const id = Number(req.params.id);
    if (!queue.cancel(id)) return res.status(409).json({ error: "this deploy is not running" });
    audit.add(req.authUser, "cancel", `#${id}`);
    res.json({ cancelling: true });
  });

  api.delete("/queue/:jobId", requireAjax, deployer, (req, res) => {
    const job = queue.remove(req.params.jobId);
    if (!job) return res.status(404).json({ error: "job not in queue" });
    audit.add(req.authUser, "dequeue", `${job.trigger} (${job.targetId})`);
    res.json({ removed: true });
  });

  api.post("/queue/:jobId/prioritize", requireAjax, deployer, (req, res) => {
    const job = queue.prioritize(req.params.jobId);
    if (!job) return res.status(404).json({ error: "job not in queue" });
    audit.add(req.authUser, "prioritize", `${job.trigger} (${job.targetId})`);
    res.json({ moved: true });
  });

  api.post("/queue/pause", requireAjax, deployer, (req, res) => {
    settings.update({ paused: true });
    audit.add(req.authUser, "pause queue");
    log(`Queue paused by ${req.authUser}`);
    stateChanged();
    res.json(settings.get());
  });

  api.post("/queue/resume", requireAjax, deployer, (req, res) => {
    settings.update({ paused: false });
    audit.add(req.authUser, "resume queue");
    log(`Queue resumed by ${req.authUser}`);
    stateChanged();
    queue.start();
    res.json(settings.get());
  });

  api.get("/projects", (req, res) => res.json(projects.all()));

  api.post("/projects", requireAjax, admin, (req, res) => {
    const project = projects.create(req.body || {});
    audit.add(req.authUser, "create project", project.name);
    stateChanged();
    res.status(201).json(project);
  });

  api.put("/projects/:id", requireAjax, admin, (req, res) => {
    const project = projects.update(req.params.id, req.body || {});
    if (!project) return res.status(404).json({ error: "project not found" });
    audit.add(req.authUser, "update project", project.name);
    stateChanged();
    res.json(project);
  });

  api.delete("/projects/:id", requireAjax, admin, (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) return res.status(404).json({ error: "project not found" });
    const envs = targets.usedBy("projectId", project.id);
    if (envs.length) return res.status(409).json({ error: `Delete its ${envs.length} environment(s) first` });
    projects.remove(project.id);
    audit.add(req.authUser, "delete project", project.name);
    stateChanged();
    res.json({ deleted: true });
  });

  api.get("/servers", (req, res) => res.json(servers.all()));

  api.post("/servers", requireAjax, admin, (req, res) => {
    const server = servers.create(req.body || {});
    audit.add(req.authUser, "create server", `${server.name} (${server.user}@${server.host})`);
    stateChanged();
    res.status(201).json(server);
  });

  api.put("/servers/:id", requireAjax, admin, (req, res) => {
    const server = servers.update(req.params.id, req.body || {});
    if (!server) return res.status(404).json({ error: "server not found" });
    audit.add(req.authUser, "update server", server.name);
    stateChanged();
    res.json(server);
  });

  api.delete("/servers/:id", requireAjax, admin, (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: "server not found" });
    const envs = targets.usedBy("serverId", server.id);
    if (envs.length) return res.status(409).json({ error: `${envs.length} environment(s) deploy to this server — move or delete them first` });
    servers.remove(server.id);
    audit.add(req.authUser, "delete server", server.name);
    stateChanged();
    res.json({ deleted: true });
  });

  api.post("/servers/:id/check", requireAjax, deployer, async (req, res) => {
    const result = await servers.check(req.params.id);
    if (!result) return res.status(404).json({ error: "server not found" });
    stateChanged();
    res.json(result);
  });

  // Disk usage per server: biggest folders, and fixed cleanup tasks.
  api.get("/servers/:id/disk", admin, async (req, res, next) => {
    try {
      const result = await servers.diskUsage(req.params.id, typeof req.query.path === "string" ? req.query.path : "/");
      if (!result) return res.status(404).json({ error: "server not found" });
      res.json(result);
    } catch (err) { next(err); }
  });

  api.post("/servers/:id/cleanup", requireAjax, admin, async (req, res, next) => {
    try {
      const result = await servers.cleanup(req.params.id, req.body?.task);
      if (!result) return res.status(404).json({ error: "server not found" });
      audit.add(req.authUser, "disk cleanup", `${servers.get(req.params.id)?.name}: ${result.task}${result.ok ? "" : " (failed)"}`);
      res.json(result);
    } catch (err) { next(err); }
  });

  api.post("/ssh-key", requireAjax, admin, (req, res) => {
    try {
      const publicKey = servers.generateKey();
      audit.add(req.authUser, "generate ssh key");
      stateChanged();
      res.json({ publicKey });
    } catch (err) {
      res.status(500).json({ error: `ssh-keygen failed: ${err.message}` });
    }
  });

  api.get("/targets", (req, res) => res.json(targets.all()));

  api.post("/targets", requireAjax, admin, (req, res) => {
    const target = targets.create(req.body || {});
    audit.add(req.authUser, "create target", target.name);
    stateChanged();
    res.status(201).json(target);
  });

  api.put("/targets/:id", requireAjax, admin, (req, res) => {
    const target = targets.update(req.params.id, req.body || {});
    if (!target) return res.status(404).json({ error: "target not found" });
    audit.add(req.authUser, "update target", target.name);
    stateChanged();
    res.json(target);
  });

  api.delete("/targets/:id", requireAjax, admin, (req, res) => {
    // (queued jobs of a deleted environment are removed below)
    const removed = targets.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: "target not found" });
    for (const job of queue.list()) if (job.targetId === removed.id) queue.remove(job.id);
    audit.add(req.authUser, "delete target", removed.name);
    stateChanged();
    res.json({ deleted: true });
  });

  api.post("/targets/:id/deploy", requireAjax, deployer, (req, res) => {
    const target = targets.get(req.params.id);
    if (!target) return res.status(404).json({ error: "target not found" });
    if (!target.enabled) return res.status(409).json({ error: "target is disabled" });
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 120) : "";
    const ref = typeof req.body?.ref === "string" ? req.body.ref.trim() : "";
    // Branch, tag or commit; no leading "-" so it can't be read as a git option.
    if (ref && !/^[\w][\w.\-/]{0,99}$/.test(ref)) return res.status(400).json({ error: "Ref may contain letters, digits, . - _ / only" });
    const { job, position } = queue.enqueue({
      targetId: target.id,
      trigger: (note ? `Manual deploy: ${note}` : `Manual deploy by ${req.authUser}`) + (ref ? ` @ ${ref}` : ""),
      source: "manual",
      requestedBy: req.authUser,
      ref: ref || null,
    });
    audit.add(req.authUser, "manual deploy", target.name + (ref ? ` @ ${ref}` : "") + (note ? ` — ${note}` : ""));
    res.status(202).json({ queued: true, jobId: job.id, position });
  });

  api.get("/audit", (req, res) => res.json(audit.list()));

  // ---- accounts ----
  api.get("/users", admin, (req, res) => res.json(users.all()));

  api.post("/users", requireAjax, admin, (req, res) => {
    const user = users.create(req.body || {});
    audit.add(req.authUser, "create user", `${user.username} (${user.role})`);
    res.status(201).json(user);
  });

  api.put("/users/:id", requireAjax, admin, (req, res) => {
    const user = users.update(req.params.id, req.body || {});
    if (!user) return res.status(404).json({ error: "user not found" });
    if (user.disabled || req.body?.password) sessions.destroyUser(user.id);
    const what = [req.body?.role && `role ${user.role}`, "disabled" in (req.body || {}) && (user.disabled ? "disabled" : "enabled"), req.body?.password && "password reset"].filter(Boolean).join(", ");
    audit.add(req.authUser, "update user", `${user.username}${what ? ` — ${what}` : ""}`);
    res.json(user);
  });

  api.delete("/users/:id", requireAjax, admin, (req, res) => {
    if (req.params.id === req.user.id) return res.status(409).json({ error: "You can't delete your own account" });
    const removed = users.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: "user not found" });
    sessions.destroyUser(removed.id);
    audit.add(req.authUser, "delete user", removed.username);
    res.json({ deleted: true });
  });

  api.post("/me/password", requireAjax, (req, res) => {
    users.changeOwnPassword(req.user.id, req.body?.current, req.body?.next);
    sessions.destroyUser(req.user.id);
    const token = sessions.create(req.user.id, { ip: req.ip });
    res.set("Set-Cookie", sessionCookie(req, token, SESSION_MAX_AGE_SEC));
    audit.add(req.authUser, "change own password");
    res.json({ ok: true });
  });

  // Partial update: only the fields sent are changed.
  api.put("/settings", requireAjax, admin, (req, res) => {
    const body = req.body || {};
    const patch = {};
    if ("historyLimit" in body) {
      const limit = Number(body.historyLimit);
      if (!Number.isInteger(limit) || limit < 5 || limit > 1000) {
        return res.status(400).json({ error: "History limit must be 5–1000" });
      }
      patch.historyLimit = limit;
    }
    if ("publicUrl" in body) {
      const url = String(body.publicUrl || "").trim().replace(/\/+$/, "");
      if (url && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(url)) {
        return res.status(400).json({ error: "Dashboard URL must look like http://192.168.100.21:4000" });
      }
      patch.publicUrl = url;
    }
    if ("maxParallel" in body) {
      const value = Number(body.maxParallel);
      if (!Number.isInteger(value) || value < 1 || value > 10) {
        return res.status(400).json({ error: "Parallel deploys must be 1–10" });
      }
      patch.maxParallel = value;
    }
    for (const key of ["alertCpu", "alertMem", "alertDisk"]) {
      if (!(key in body)) continue;
      const value = Number(body[key]);
      if (!Number.isInteger(value) || (value !== 0 && (value < 50 || value > 100))) {
        return res.status(400).json({ error: "Alert thresholds must be 50–100% (0 = off)" });
      }
      patch[key] = value;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: "nothing to update" });
    settings.update(patch);
    if ("historyLimit" in patch) history.trim();
    if ("maxParallel" in patch) queue.start();
    audit.add(req.authUser, "update settings", Object.entries(patch).map(([k, v]) => `${k}=${v || "—"}`).join(", "));
    stateChanged();
    res.json(settings.get());
  });

  api.get("/notifications", (req, res) => res.json(notifier.list()));

  api.post("/notifications", requireAjax, admin, (req, res) => {
    const channel = notifier.create(req.body || {});
    audit.add(req.authUser, "create notification", `${channel.name} (${channel.type})`);
    res.status(201).json(channel);
  });

  api.put("/notifications/:id", requireAjax, admin, (req, res) => {
    const channel = notifier.update(req.params.id, req.body || {});
    if (!channel) return res.status(404).json({ error: "channel not found" });
    audit.add(req.authUser, "update notification", `${channel.name} (${channel.type})`);
    res.json(channel);
  });

  api.delete("/notifications/:id", requireAjax, admin, (req, res) => {
    const removed = notifier.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: "channel not found" });
    audit.add(req.authUser, "delete notification", `${removed.name} (${removed.type})`);
    res.json({ deleted: true });
  });

  api.post("/notifications/:id/test", requireAjax, admin, async (req, res) => {
    const result = await notifier.test(req.params.id);
    if (!result) return res.status(404).json({ error: "channel not found" });
    audit.add(req.authUser, "test notification", `${notifier.get(req.params.id)?.name}: ${result.ok ? "ok" : result.error}`);
    res.status(result.ok ? 200 : 502).json(result.ok ? result : { ...result, error: result.error });
  });

  app.use("/api", api);
} else {
  console.warn("DASHBOARD_USER/DASHBOARD_PASSWORD not set — dashboard disabled.");
}

if (DASHBOARD_USER && DASHBOARD_PASSWORD && !EVENTS_TOKEN) {
  console.warn("EVENTS_TOKEN not set — the Chrome extension can't authenticate to /api/events " +
    "(browsers can't send Basic Auth headers over EventSource). Set EVENTS_TOKEN in .env.");
}

// Validation errors from targets.js carry status 400.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  if (status >= 500) log(`Error on ${req.method} ${req.path}: ${err.stack || err.message}`);
  res.status(status).json({ error: status >= 500 ? "internal error" : err.message });
});

const server = app.listen(PORT, () => {
  log(`Bitbucket webhook listener on port ${PORT}`);
  if (queue.jobs.length) log(`Resuming ${queue.jobs.length} queued deploy(s)`);
  queue.start();
});

server.on("error", (err) => {
  console.error(`Cannot listen on port ${PORT}: ${err.message}`);
  history.flushSync();
  process.exit(1);
});

let stopping = false;
function shutdown(signal, code = 0) {
  if (stopping) return;
  stopping = true;
  log(`Received ${signal} — shutting down`);
  try {
    queue.shutdown(signal);
    history.flushSync();
  } catch (err) {
    console.error(err);
  }
  server.close();
  process.exit(code);
}

for (const signal of ["SIGTERM", "SIGINT", "SIGUSR2"]) {
  process.once(signal, () => shutdown(signal));
}
process.on("uncaughtException", (err) => {
  log(`Uncaught exception: ${err.stack || err.message}`);
  shutdown("uncaughtException", 1);
});
