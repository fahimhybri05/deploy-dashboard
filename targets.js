import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { readJson, writeJson } from "./store.js";

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = new Set(["WEBHOOK_SECRET", "DASHBOARD_USER", "DASHBOARD_PASSWORD", "EVENTS_TOKEN"]);
const MAX_COMMANDS = 20_000;

const escapeRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

// Branch patterns support "*" as a wildcard, e.g. "release/*".
export function branchMatches(pattern, branch) {
  if (!pattern || !branch) return false;
  const re = new RegExp(`^${pattern.split("*").map(escapeRe).join(".*")}$`);
  return re.test(branch);
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// A deploy target ("environment"): belongs to a project, runs on a server,
// fires when its branch is merged, and either runs a script file or a list of
// commands written in the dashboard.
export class Targets {
  // lookups: { getProject(id), getServer(id) }
  constructor(file, seed, scriptRoots, lookups) {
    this.file = file;
    this.scriptRoots = scriptRoots;
    this.lookups = lookups;
    const saved = readJson(file, null);
    if (Array.isArray(saved)) {
      this.list = saved;
      // Targets from before projects/servers existed.
      let changed = false;
      for (const t of this.list) {
        if (!t.projectId) { t.projectId = "default"; changed = true; }
        if (!t.serverId) { t.serverId = "local"; changed = true; }
        if (!t.mode) { t.mode = "script"; changed = true; }
      }
      if (changed) this.#save();
    } else {
      const now = new Date().toISOString();
      this.list = [{ ...seed, createdAt: now, updatedAt: now }];
      this.#save();
    }
  }

  #save() {
    writeJson(this.file, this.list);
  }

  #view(t) {
    const server = this.lookups.getServer(t.serverId);
    const local = !server || server.type === "local";
    // Only checkable for things on this machine; null = unknown (remote).
    let scriptExists = null;
    if (local && t.mode === "script") {
      try { scriptExists = fs.statSync(t.scriptPath).isFile(); } catch { scriptExists = false; }
    }
    if (local && t.mode === "commands") {
      try { scriptExists = fs.statSync(t.workDir).isDirectory(); } catch { scriptExists = false; }
    }
    const project = this.lookups.getProject(t.projectId);
    return {
      ...t,
      env: { ...(t.env || {}) },
      scriptExists,
      projectName: project?.name || "—",
      serverName: server?.name || "—",
      effectiveRepo: t.repoSlug || project?.repoSlug || "",
    };
  }

  all() {
    return this.list.map((t) => this.#view(t));
  }

  get(id) {
    return this.list.find((t) => t.id === id) || null;
  }

  usedBy(field, id) {
    return this.list.filter((t) => t[field] === id);
  }

  // Environments that should deploy for a merge. An environment without its own
  // repository uses its project's; if both are empty it accepts any repository.
  matching(repoSlug, branch) {
    return this.list.filter((t) => {
      if (!t.enabled || !t.autoDeploy) return false;
      const repo = t.repoSlug || this.lookups.getProject(t.projectId)?.repoSlug || "";
      return (!repo || repo === repoSlug) && branchMatches(t.branch, branch);
    });
  }

  create(input) {
    const clean = this.validate(input);
    const now = new Date().toISOString();
    const target = { id: randomUUID().slice(0, 8), ...clean, createdAt: now, updatedAt: now };
    this.list.push(target);
    this.#save();
    return this.#view(target);
  }

  update(id, input) {
    const existing = this.get(id);
    if (!existing) return null;
    const clean = this.validate({ ...existing, ...input }, existing);
    Object.assign(existing, clean, { updatedAt: new Date().toISOString() });
    this.#save();
    return this.#view(existing);
  }

  remove(id) {
    const index = this.list.findIndex((t) => t.id === id);
    if (index < 0) return null;
    const [removed] = this.list.splice(index, 1);
    this.#save();
    return removed;
  }

  #checkLocalScript(scriptPath) {
    let real;
    try {
      real = fs.realpathSync(scriptPath);
      if (!fs.statSync(real).isFile()) throw new Error();
    } catch {
      throw new ValidationError(`Script not found: ${scriptPath}`);
    }
    const allowed = this.scriptRoots.some((root) => {
      let realRoot = root;
      try { realRoot = fs.realpathSync(root); } catch { /* use as given */ }
      return real === realRoot || real.startsWith(realRoot.endsWith("/") ? realRoot : `${realRoot}/`);
    });
    if (!allowed) {
      throw new ValidationError(`Script must be inside: ${this.scriptRoots.join(", ")} (set SCRIPT_ROOTS in .env)`);
    }
  }

  // existing: the saved environment when editing. A saved script path is
  // re-checked only if it, the server, or the mode changes.
  validate(input, existing = null) {
    const str = (v) => (typeof v === "string" ? v.trim() : "");
    const name = str(input.name);
    const description = str(input.description);
    const repoSlug = str(input.repoSlug);
    const branch = str(input.branch);
    const projectId = str(input.projectId) || "default";
    const serverId = str(input.serverId) || "local";
    const mode = input.mode === "commands" ? "commands" : "script";
    const timeoutMin = Number(input.timeoutMin ?? 30);

    if (!name || name.length > 60) throw new ValidationError("Name is required (max 60 characters)");
    if (description.length > 200) throw new ValidationError("Description is too long (max 200 characters)");
    if (!this.lookups.getProject(projectId)) throw new ValidationError("Pick a project");
    const server = this.lookups.getServer(serverId);
    if (!server) throw new ValidationError("Pick a server");
    if (repoSlug && !/^[\w.-]+\/[\w.-]+$/.test(repoSlug)) throw new ValidationError("Repository must look like workspace/repo-slug");
    if (!branch || branch.length > 100 || !/^[\w.\-/*]+$/.test(branch)) throw new ValidationError("Branch is required (letters, digits, . - _ / and * only)");
    if (!Number.isInteger(timeoutMin) || timeoutMin < 0 || timeoutMin > 1440) throw new ValidationError("Timeout must be 0–1440 minutes (0 = no timeout)");

    const local = server.type === "local";
    let scriptPath = "";
    let workDir = "";
    let commands = "";
    if (mode === "script") {
      scriptPath = str(input.scriptPath);
      if (!path.isAbsolute(scriptPath)) throw new ValidationError("Script path must be an absolute path");
      const unchanged = existing && existing.scriptPath === scriptPath && existing.serverId === serverId && existing.mode === mode;
      if (local && !unchanged) this.#checkLocalScript(scriptPath);
    } else {
      workDir = str(input.workDir);
      commands = typeof input.commands === "string" ? input.commands.replace(/\r\n/g, "\n").trim() : "";
      if (!path.isAbsolute(workDir)) throw new ValidationError("Working folder must be an absolute path");
      if (local && !(existing && existing.workDir === workDir && existing.serverId === serverId)) {
        try {
          if (!fs.statSync(workDir).isDirectory()) throw new Error();
        } catch {
          throw new ValidationError(`Working folder not found on this server: ${workDir}`);
        }
      }
      if (!commands) throw new ValidationError("Write at least one command");
      if (commands.length > MAX_COMMANDS) throw new ValidationError("Commands are too long (max 20,000 characters)");
    }

    // Release tracking: the git checkout to read commits from, and an optional
    // URL that must answer 2xx/3xx after a deploy (checked from the target server).
    const repoDir = str(input.repoDir) || (mode === "commands" ? workDir : "");
    if (repoDir && !path.isAbsolute(repoDir)) throw new ValidationError("Git folder must be an absolute path");
    const healthUrl = str(input.healthUrl);
    if (healthUrl) {
      let u;
      try { u = new URL(healthUrl); } catch { throw new ValidationError("Health check URL is not a valid URL"); }
      if (!/^https?:$/.test(u.protocol)) throw new ValidationError("Health check URL must start with http:// or https://");
    }
    const healthTimeoutSec = Number(input.healthTimeoutSec ?? 60);
    if (!Number.isInteger(healthTimeoutSec) || healthTimeoutSec < 5 || healthTimeoutSec > 600) throw new ValidationError("Health check wait must be 5–600 seconds");
    const autoRollback = input.autoRollback === true;
    if (autoRollback && !repoDir) throw new ValidationError("Automatic rollback needs the git folder, to know which commit to go back to");

    const env = {};
    const rawEnv = input.env && typeof input.env === "object" ? input.env : {};
    const keys = Object.keys(rawEnv);
    if (keys.length > 50) throw new ValidationError("At most 50 environment variables");
    for (const key of keys) {
      if (!ENV_KEY.test(key)) throw new ValidationError(`Invalid variable name: ${key}`);
      if (RESERVED_ENV.has(key)) throw new ValidationError(`${key} cannot be passed to deploy scripts`);
      const value = String(rawEnv[key] ?? "");
      if (value.length > 2000) throw new ValidationError(`Value of ${key} is too long`);
      env[key] = value;
    }

    return {
      name,
      description,
      projectId,
      serverId,
      repoSlug,
      branch,
      mode,
      scriptPath,
      workDir,
      commands,
      stopOnError: input.stopOnError !== false,
      echoCommands: input.echoCommands !== false,
      timeoutMin,
      repoDir,
      healthUrl,
      healthTimeoutSec,
      autoRollback,
      enabled: input.enabled !== false,
      autoDeploy: input.autoDeploy !== false,
      env,
    };
  }
}
