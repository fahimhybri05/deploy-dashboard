import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { readJson, writeJson } from "./store.js";
import { shq } from "./servers.js";

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
// Never hand the server's own secrets to deploy scripts.
const SECRET_ENV = ["WEBHOOK_SECRET", "DASHBOARD_USER", "DASHBOARD_PASSWORD", "EVENTS_TOKEN"];
const KILL_GRACE_MS = 10_000;
// After the script exits, wait this long for its output pipes to close.
// Background processes it started can hold them open forever.
const EXIT_GRACE_MS = 3_000;
const FLUSH_INTERVAL_MS = 250;
const TAIL_LINES = 50;
// First stdout line of a remote run: the remote shell's PID, used to cancel it.
const PID_MARKER = "__DEPLOY_PID__=";
// Deploys (npm builds etc.) run at lower CPU priority, so live apps stay responsive.
const DEPLOY_NICE = 10;
// Prefix bash prints before each command when "show commands" is on.
export const CMD_PREFIX = "▸ ";

function lineSplitter(onLine) {
  let buffer = "";
  const clean = (line) => {
    const lastCr = line.lastIndexOf("\r");
    return (lastCr >= 0 ? line.slice(lastCr + 1) : line).replace(ANSI, "");
  };
  return {
    push(chunk) {
      buffer += chunk.toString();
      const parts = buffer.split("\n");
      buffer = parts.pop();
      for (const part of parts) onLine(clean(part));
    },
    end() {
      if (buffer) onLine(clean(buffer));
      buffer = "";
    },
  };
}

// Deploy queue. Jobs wait in data/queue.json (so they survive restarts) and
// start oldest first. One deploy runs per server at a time; different servers
// can deploy in parallel up to settings.maxParallel.
export class DeployQueue {
  constructor({ file, history, targets, servers, projects, settings, events, log }) {
    Object.assign(this, { file, history, targets, servers, projects, settings, events, log });
    const saved = readJson(file, []);
    this.jobs = Array.isArray(saved) ? saved : [];
    this.active = new Map(); // runId -> active run state
  }

  get deploying() {
    return this.active.size > 0;
  }

  // Oldest running deploy (kept for the Chrome extension / old clients).
  get currentRun() {
    const first = this.active.values().next().value;
    return first ? { ...first.run } : null;
  }

  runningRuns() {
    return [...this.active.values()].map((a) => ({ ...a.run }));
  }

  list() {
    return this.jobs.map((job, index) => ({ ...job, position: index + 1 }));
  }

  #save() {
    writeJson(this.file, this.jobs);
  }

  #changed() {
    this.#save();
    this.events.emit("queue", this.list());
  }

  // ref: a commit, tag or branch the deploy should check out (DEPLOY_REF).
  // front: put the job first in line (used for rollbacks).
  enqueue({ targetId, trigger, pr = null, source, requestedBy = null, rerunOf = null, ref = null, rollbackOf = null, note = null, front = false }) {
    const job = {
      id: randomUUID().slice(0, 8),
      targetId,
      trigger,
      pr,
      source,
      requestedBy,
      rerunOf,
      ref,
      rollbackOf,
      note,
      queuedAt: new Date().toISOString(),
    };
    if (front) this.jobs.unshift(job);
    else this.jobs.push(job);
    const position = front ? 1 : this.jobs.length;
    this.log(`Queued job ${job.id} for target "${targetId}" (${trigger}) — position ${position}`);
    this.#changed();
    setImmediate(() => this.#next());
    return { job, position, deploying: this.deploying };
  }

  remove(jobId) {
    const index = this.jobs.findIndex((j) => j.id === jobId);
    if (index < 0) return null;
    const [job] = this.jobs.splice(index, 1);
    this.#changed();
    return job;
  }

  prioritize(jobId) {
    const index = this.jobs.findIndex((j) => j.id === jobId);
    if (index < 0) return null;
    const [job] = this.jobs.splice(index, 1);
    this.jobs.unshift(job);
    this.#changed();
    return job;
  }

  start() {
    this.#next();
  }

  cancel(runId) {
    const active = this.active.get(runId);
    if (!active || active.done) return false;
    this.#system(active, "Cancel requested — stopping deploy");
    this.#kill(active, "cancelled");
    return true;
  }

  // Called on SIGTERM/SIGINT: stop running deploys and save everything.
  shutdown(signal) {
    for (const active of [...this.active.values()]) {
      if (active.done) continue;
      this.#system(active, `Server stopping (${signal}) — deploy interrupted`);
      this.#kill(active, "interrupted");
      this.#finish(active, "interrupted", null, "Server stopped while this deploy was running");
    }
    this.#save();
  }

  #serverOf(job) {
    return this.targets.get(job.targetId)?.serverId || `missing:${job.targetId}`;
  }

  #next() {
    if (this.settings.get().paused) return;
    const maxParallel = Math.max(1, Number(this.settings.get().maxParallel) || 1);
    let changed = false;
    while (this.active.size < maxParallel) {
      const busy = new Set([...this.active.values()].map((a) => a.serverKey));
      const index = this.jobs.findIndex((job) => !busy.has(this.#serverOf(job)));
      if (index < 0) break;
      const [job] = this.jobs.splice(index, 1);
      changed = true;
      this.#execute(job);
    }
    if (changed) this.#changed();
  }

  #payload(run, tail = []) {
    return { ...run, lines: tail };
  }

  #execute(job) {
    const target = this.targets.get(job.targetId);
    const server = target ? this.servers.get(target.serverId) : null;
    const project = target ? this.projects.get(target.projectId) : null;
    const run = this.history.create({
      jobId: job.id,
      targetId: job.targetId,
      targetName: target?.name ?? job.targetId,
      projectId: target?.projectId ?? null,
      projectName: project?.name ?? null,
      serverId: target?.serverId ?? null,
      serverName: server?.name ?? null,
      trigger: job.trigger,
      pr: job.pr,
      source: job.source,
      requestedBy: job.requestedBy,
      rerunOf: job.rerunOf,
      ref: job.ref || null,
      rollbackOf: job.rollbackOf || null,
      note: job.note || null,
      queuedAt: job.queuedAt,
    });
    const active = {
      job, run, server, child: null, pending: [], tail: [], done: false, remotePid: null,
      serverKey: this.#serverOf(job),
      reason: null, flushTimer: null, killTimers: [], timeoutTimer: null, exitTimer: null,
    };
    this.active.set(run.id, active);

    const where = server?.type === "ssh" ? ` on ${server.name} (${server.user}@${server.host})` : "";
    this.log(`Deploy started (${run.trigger}) -> ${target?.name ?? "(no target)"}${where}`);
    this.events.emit("start", this.#payload(run));
    this.#system(active, `Run #${run.id} · ${project?.name ? `${project.name} / ` : ""}${run.targetName}${where} · ${run.trigger}`);

    const fail = (message, status = "failed") => {
      this.#system(active, message);
      this.#finish(active, status, null, message);
    };
    if (!target) return fail("Environment no longer exists — nothing to run");
    if (!server) return fail("Server no longer exists — nothing to run");
    if (!target.enabled) return fail("Environment is disabled — skipped", "cancelled");

    const spec = this.#spec(target, server, run, job);
    if (spec.error) return fail(spec.error);
    this.#system(active, spec.describe);
    if (job.ref) this.#system(active, `Requested ref: ${job.ref}`);
    this.#begin(active, target, server, spec).catch((e) => fail(`Failed to start: ${e.message}`));
  }

  // Read the checkout's commit, then start the deploy process.
  async #begin(active, target, server, spec) {
    const { run } = active;
    const fail = (message) => {
      this.#system(active, message);
      this.#finish(active, "failed", null, message);
    };
    if (target.repoDir) {
      const git = await this.#gitInfo(server, target.repoDir);
      if (git) {
        run.previousCommit = git.sha;
        this.#system(active, `Current commit: ${git.sha.slice(0, 10)} ${git.subject}`);
      } else {
        this.#system(active, `Could not read the git commit in ${target.repoDir}`);
      }
    }
    if (active.done) return;
    if (active.reason) {
      this.#finish(active, active.reason, null, active.reason === "cancelled" ? "Cancelled from the dashboard" : null);
      return;
    }

    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: true, // own process group, so cancel/timeout stops the whole local tree
        stdio: [spec.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return fail(`Failed to start: ${err.message}`);
    }
    active.child = child;
    run.pid = child.pid;
    if (server.type === "local") {
      try { os.setPriority(child.pid, DEPLOY_NICE); } catch { /* not permitted: run at normal priority */ }
    }
    if (spec.stdin != null) {
      child.stdin.on("error", () => { /* process exited before reading everything */ });
      child.stdin.end(spec.stdin);
    }

    const remote = server.type === "ssh";
    const out = lineSplitter((line) => {
      if (remote && active.remotePid == null && line.startsWith(PID_MARKER)) {
        active.remotePid = Number(line.slice(PID_MARKER.length)) || null;
        return;
      }
      this.#line(active, "[deploy]", line);
    });
    const err = lineSplitter((line) => this.#line(active, "[deploy:err]", line));
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));

    const done = async (code, signal) => {
      if (active.ending) return;
      active.ending = true;
      out.end();
      err.end();
      let status = active.reason ?? (code === 0 ? "success" : "failed");
      let note = signal ? `Stopped by ${signal}` : code !== 0 ? `Exit code ${code}` : null;
      if (remote && code === 255 && !active.reason) note = "SSH connection failed (exit code 255) — check the server on the Servers page";
      if (active.reason === "cancelled") note = "Cancelled from the dashboard";
      if (active.reason === "interrupted") note = "Server stopped while this deploy was running";
      if (active.reason === "timeout") note = `Timed out after ${target.timeoutMin} min`;

      if (!active.reason && (status === "success" || status === "failed")) {
        const after = await this.#afterRun(active, target, server, status === "success")
          .catch((e) => ({ error: status === "success" ? `Post-deploy check failed: ${e.message}` : null }));
        if (after.error && status === "success") {
          status = "failed";
          note = after.error;
        }
      }
      if (active.reason === "cancelled") {
        status = "cancelled";
        note = "Cancelled from the dashboard";
      }
      this.#finish(active, status, code, note);
      if (status === "failed" && !active.reason) this.#maybeRollback(active, target);
    };

    child.on("error", (e) => {
      this.#system(active, `Process error: ${e.message}`);
      this.#finish(active, "failed", null, e.message);
    });
    child.on("exit", (code, signal) => {
      active.exitTimer = setTimeout(() => done(code, signal), EXIT_GRACE_MS);
    });
    child.on("close", (code, signal) => {
      clearTimeout(active.exitTimer);
      done(code, signal);
    });

    const timeoutMin = Number(target.timeoutMin) || 0;
    if (timeoutMin > 0) {
      active.timeoutTimer = setTimeout(() => {
        this.#system(active, `Timed out after ${timeoutMin} min — stopping deploy`);
        this.#kill(active, "timeout");
      }, timeoutMin * 60_000);
    }
  }

  // Run a short shell script on the environment's server; null on failure.
  async #gitInfo(server, dir) {
    const script = `git -C ${shq(dir)} log -1 --format='%H%x09%s' 2>/dev/null`;
    const { code, stdout } = await this.servers.run(server, script, 15_000);
    const line = stdout.trim().split("\n").pop() || "";
    const [sha, ...subject] = line.split("\t");
    if (code !== 0 || !/^[0-9a-f]{40}$/.test(sha || "")) return null;
    return { sha, subject: subject.join("\t").slice(0, 200) };
  }

  // After the deploy script: record the deployed commit, then health-check.
  // Returns { error } when the health check fails.
  async #afterRun(active, target, server, succeeded) {
    const { run } = active;
    if (target.repoDir) {
      const git = await this.#gitInfo(server, target.repoDir);
      if (git) {
        run.commit = git.sha;
        run.commitSubject = git.subject;
        const same = run.previousCommit === git.sha;
        this.#system(active, `${succeeded ? "Deployed" : "Checkout is now at"} commit ${git.sha.slice(0, 10)} ${git.subject}${same ? " (unchanged)" : ""}`);
      }
    }
    if (!succeeded || !target.healthUrl) return {};
    const ok = await this.#healthCheck(active, target, server);
    run.health = ok ? "ok" : "failed";
    return ok ? {} : { error: `Health check failed: ${target.healthUrl}` };
  }

  // Poll the health URL until it answers 2xx/3xx or the wait runs out.
  // Checked from the environment's server, so localhost URLs work for remote servers.
  async #healthCheck(active, target, server) {
    const deadline = Date.now() + (target.healthTimeoutSec || 60) * 1000;
    this.#system(active, `Health check: ${target.healthUrl} (up to ${target.healthTimeoutSec || 60}s)`);
    for (let attempt = 1; ; attempt++) {
      let result;
      if (server.type === "local") {
        try {
          const res = await fetch(target.healthUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
          result = { status: res.status };
        } catch (err) {
          result = { error: err.cause?.code || err.message };
        }
      } else {
        const script = `command -v curl >/dev/null || { echo NO_CURL; exit 0; }; curl -s -o /dev/null -w '%{http_code}' --max-time 10 ${shq(target.healthUrl)} || true`;
        const { stdout } = await this.servers.run(server, script, 20_000);
        const text = stdout.trim();
        if (text === "NO_CURL") {
          this.#system(active, "Health check skipped: curl is not installed on the server");
          return true;
        }
        const code = Number(text.slice(-3));
        result = code > 0 ? { status: code } : { error: "no response" };
      }
      if (active.reason) return false;
      if (result.status >= 200 && result.status < 400) {
        this.#system(active, `Health check passed (HTTP ${result.status}, attempt ${attempt})`);
        return true;
      }
      const why = result.status ? `HTTP ${result.status}` : result.error;
      if (Date.now() + 5_000 > deadline) {
        this.#system(active, `Health check failed after ${attempt} attempt(s): ${why}`);
        return false;
      }
      this.#system(active, `Health check attempt ${attempt}: ${why} — retrying in 5s`);
      await new Promise((r) => setTimeout(r, 5_000));
      if (active.reason) return false;
    }
  }

  // A failed deploy that moved the checkout goes back to the commit it started from.
  #maybeRollback(active, target) {
    const { run, job } = active;
    if (!target.autoRollback || job.rollbackOf || !run.previousCommit) return;
    if (!run.commit || run.commit === run.previousCommit) {
      this.log(`Run #${run.id} failed, but the commit did not change — no rollback needed`);
      return;
    }
    const { job: rb } = this.enqueue({
      targetId: target.id,
      trigger: `Automatic rollback to ${run.previousCommit.slice(0, 10)} (after #${run.id} failed)`,
      ref: run.previousCommit,
      rollbackOf: run.id,
      requestedBy: "auto-rollback",
      source: job.source,
      note: `Automatic rollback after run #${run.id} failed`,
      front: true,
    });
    run.rolledBackBy = rb.id;
    this.history.flushSync?.();
    this.log(`Run #${run.id} failed — queued rollback to ${run.previousCommit.slice(0, 10)} (job ${rb.id})`);
  }

  // How to run an environment: which process, where, with what input.
  #spec(target, server, run, job) {
    const pr = job.pr || {};
    const deployEnv = {
      ...(target.env || {}),
      DEPLOY_RUN_ID: String(run.id),
      DEPLOY_PROJECT: run.projectName || "",
      DEPLOY_TARGET: target.name,
      DEPLOY_TARGET_ID: target.id,
      DEPLOY_SERVER: server.name,
      DEPLOY_SOURCE: job.source || "",
      DEPLOY_PR_ID: pr.id != null ? String(pr.id) : "",
      DEPLOY_PR_TITLE: pr.title || "",
      DEPLOY_SOURCE_BRANCH: pr.sourceBranch || "",
      DEPLOY_DEST_BRANCH: pr.destBranch || (target.branch.includes("*") ? "" : target.branch),
      DEPLOY_REPO: pr.repoSlug || target.repoSlug || this.projects.get(target.projectId)?.repoSlug || "",
      DEPLOY_COMMIT: pr.mergeCommit || "",
      DEPLOY_REF: job.ref || "",
      DEPLOY_ROLLBACK: job.rollbackOf ? "1" : "",
    };
    const exports = Object.entries(deployEnv).map(([k, v]) => `export ${k}=${shq(v)}`).join("\n");
    const header = target.mode === "commands"
      ? [target.stopOnError !== false ? "set -eo pipefail" : "", target.echoCommands !== false ? `PS4=${shq(CMD_PREFIX)}; set -x` : ""].filter(Boolean).join("\n")
      : "";

    // Braces make bash read the whole script before running it, so a command
    // that reads stdin can't swallow the rest; stdin is then /dev/null.
    const wrap = (script) => `{\nexec </dev/null\n${script}\n}\n`;

    if (server.type === "local") {
      const env = { ...process.env, ...deployEnv };
      for (const key of SECRET_ENV) delete env[key];
      if (target.mode === "script") {
        if (!fs.existsSync(target.scriptPath)) return { error: `Deploy script not found: ${target.scriptPath}` };
        return {
          cmd: "/bin/bash", args: [target.scriptPath], cwd: path.dirname(target.scriptPath), env, stdin: null,
          describe: `$ /bin/bash ${target.scriptPath}  (cwd ${path.dirname(target.scriptPath)})`,
        };
      }
      if (!fs.existsSync(target.workDir)) return { error: `Working folder not found: ${target.workDir}` };
      return {
        cmd: "/bin/bash", args: ["-s"], cwd: target.workDir, env, stdin: wrap(`${header}\n${target.commands}`),
        describe: `Running ${target.commands.split("\n").filter((l) => l.trim()).length} command line(s) in ${target.workDir}`,
      };
    }

    // Remote: ssh runs "echo PID; exec bash -s" and we send the script on stdin.
    // The remote shell is its session's leader, so its PID is the process group to kill.
    const remoteCommand = `echo ${PID_MARKER}$$; exec nice -n ${DEPLOY_NICE} bash -s`;
    const body = target.mode === "script"
      ? `cd ${shq(path.dirname(target.scriptPath))} || exit 1\nexec bash ${shq(target.scriptPath)} < /dev/null`
      : `cd ${shq(target.workDir)} || exit 1\n${header}\n${target.commands}`;
    const env = { ...process.env };
    for (const key of SECRET_ENV) delete env[key];
    return {
      cmd: "ssh",
      args: this.servers.sshArgs(server, remoteCommand),
      cwd: process.cwd(),
      env,
      stdin: wrap(`${exports}\n${body}`),
      describe: `$ ssh ${server.user}@${server.host}:${server.port || 22} → ${target.mode === "script" ? `bash ${target.scriptPath}` : `commands in ${target.workDir}`}`,
    };
  }

  #line(active, stream, text) {
    const entry = `${new Date().toISOString()} ${stream} ${text}`;
    if (stream !== "[system]") this.log(`${stream} ${text}`);
    active.pending.push(entry);
    active.tail.push(entry);
    if (active.tail.length > TAIL_LINES) active.tail.shift();
    if (!active.flushTimer) {
      active.flushTimer = setTimeout(() => this.#flush(active), FLUSH_INTERVAL_MS);
    }
  }

  #system(active, text) {
    this.#line(active, "[system]", text);
  }

  // Write buffered lines to the run's log file, then stream them to dashboards.
  #flush(active) {
    clearTimeout(active.flushTimer);
    active.flushTimer = null;
    if (!active.pending.length) return;
    const lines = active.pending;
    active.pending = [];
    const from = active.run.lineCount;
    this.history.appendLines(active.run, lines);
    this.events.emit("log", { id: active.run.id, from, lines });
  }

  #kill(active, reason) {
    if (active.done || active.reason) return;
    active.reason = reason;
    // Not started yet (reading git), or already exited (health check):
    // #begin / done() see the reason and finish the run.
    if (!active.child || active.child.exitCode != null || active.child.signalCode != null) return;
    const pid = active.child.pid;
    const local = (sig) => {
      try { process.kill(-pid, sig); } catch { try { active.child.kill(sig); } catch { /* gone */ } }
    };
    const later = (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      active.killTimers.push(timer);
    };

    if (active.server?.type === "ssh") {
      // Stop the remote process group first; closing ssh alone may leave it running.
      const remote = (sig) => {
        if (!active.remotePid) return;
        const cmd = `kill -${sig} -- -${active.remotePid} 2>/dev/null || kill -${sig} ${active.remotePid} 2>/dev/null; true`;
        try {
          spawn("ssh", this.servers.sshArgs(active.server, cmd), { stdio: "ignore", detached: true }).unref();
        } catch { /* best effort */ }
      };
      remote("TERM");
      later(5_000, () => local("SIGTERM"));
      later(KILL_GRACE_MS, () => { remote("KILL"); local("SIGKILL"); });
      return;
    }
    local("SIGTERM");
    later(KILL_GRACE_MS, () => local("SIGKILL"));
  }

  #finish(active, status, exitCode, error) {
    if (active.done) return;
    active.done = true;
    clearTimeout(active.timeoutTimer);
    clearTimeout(active.exitTimer);
    if (status !== "interrupted") active.killTimers.forEach(clearTimeout);

    const label = { success: "Deploy succeeded", failed: "Deploy failed", cancelled: "Deploy cancelled", timeout: "Deploy timed out", interrupted: "Deploy interrupted" }[status] || status;
    // Script exited 0 but a post-deploy check failed: say why instead of "exit code 0".
    const detail = status === "failed" && exitCode === 0 && error ? `: ${error}` : exitCode != null ? ` (exit code ${exitCode})` : "";
    this.#system(active, `${label}${detail}`);
    this.#flush(active);
    this.history.finish(active.run, { status, exitCode, error });
    this.log(`Deploy finished with exit code ${exitCode} (${status})`);

    const eventType = status === "success" ? "complete" : status === "cancelled" ? "cancelled" : "error";
    this.events.emit(eventType, this.#payload(active.run, active.tail), error);

    this.active.delete(active.run.id);
    setImmediate(() => this.#next());
  }
}
