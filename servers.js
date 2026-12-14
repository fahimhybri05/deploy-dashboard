import { spawn, execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { readJson, writeJson } from "./store.js";

const CHECK_TIMEOUT_MS = 20_000;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// Single-quote a value for a POSIX shell.
// Fixed, safe-by-design cleanup commands. Nothing user-supplied is run.
const CLEANUP_TASKS = [
  { id: "npm-cache", tool: "npm", label: "Clear npm cache", description: "npm cache clean --force (packages are downloaded again when needed)", command: "npm cache clean --force && echo 'npm cache cleared'" },
  { id: "pm2-logs", tool: "pm2", label: "Empty pm2 logs", description: "pm2 flush (deletes the log files of every pm2 app for this user)", command: "pm2 flush" },
  { id: "docker-prune", tool: "docker", label: "Remove unused Docker data", description: "docker system prune -f (stopped containers, unused networks, dangling images, build cache)", command: "docker system prune -f" },
  { id: "journal", tool: "journalctl", sudo: true, label: "Shrink system journal", description: "sudo journalctl --vacuum-time=7d (keeps the last 7 days of system logs)", command: "sudo -n journalctl --vacuum-time=7d" },
  { id: "apt-clean", tool: "apt-get", sudo: true, label: "Clear apt package cache", description: "sudo apt-get clean (downloaded .deb files)", command: "sudo -n apt-get clean && echo 'apt cache cleared'" },
];

export const shq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

// Prints key=value lines describing the machine; works on any Linux with procps + coreutils.
const STATS_SCRIPT = `
echo "host=$(hostname)"
echo "os=$(uname -sr)"
echo "cores=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)"
echo "load=$(cut -d' ' -f1-3 /proc/loadavg)"
echo "uptime=$(cut -d' ' -f1 /proc/uptime)"
free -b | awk '/^Mem:/{print "mem_total="$2; print "mem_avail="$7} /^Swap:/{print "swap_total="$2; print "swap_used="$3}'
df -B1 -P / | awk 'NR==2{print "disk_total="$2; print "disk_used="$3; print "disk_free="$4}'
echo "cpu1=$(head -1 /proc/stat)"
sleep 1
echo "cpu2=$(head -1 /proc/stat)"
`;

function parseStats(output) {
  const kv = {};
  for (const line of output.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  const num = (k) => (kv[k] != null && kv[k] !== "" ? Number(kv[k]) : null);
  let cpu = null;
  const parseCpu = (s) => (s || "").split(/\s+/).slice(1).map(Number);
  const a = parseCpu(kv.cpu1);
  const b = parseCpu(kv.cpu2);
  if (a.length >= 4 && b.length >= 4) {
    const idle = (v) => v[3] + (v[4] || 0);
    const total = (v) => v.slice(0, 8).reduce((s, x) => s + (x || 0), 0);
    const dTotal = total(b) - total(a);
    if (dTotal > 0) cpu = Math.max(0, Math.min(100, (1 - (idle(b) - idle(a)) / dTotal) * 100));
  }
  const memTotal = num("mem_total");
  const memAvail = num("mem_avail");
  const diskTotal = num("disk_total");
  const diskUsed = num("disk_used");
  const diskFree = num("disk_free");
  return {
    hostname: kv.host || "",
    os: kv.os || "",
    cores: num("cores"),
    loadavg: (kv.load || "").split(" ").map(Number).filter((n) => !Number.isNaN(n)),
    uptime: num("uptime"),
    cpu,
    memory: memTotal ? { total: memTotal, used: memTotal - memAvail, available: memAvail, usedPct: ((memTotal - memAvail) / memTotal) * 100 } : null,
    swap: { total: num("swap_total") || 0, used: num("swap_used") || 0 },
    disk: diskTotal ? { mountPoint: "/", total: diskTotal, used: diskUsed, free: diskFree, usedPct: (diskUsed / (diskUsed + diskFree)) * 100 } : null,
  };
}

// Where deploys run: this machine ("local") or a remote machine reached over SSH.
export class Servers {
  constructor(file, dataDir) {
    this.file = file;
    this.sshDir = path.join(dataDir, "ssh");
    this.keyPath = path.join(this.sshDir, "deploy_ed25519");
    this.knownHosts = path.join(this.sshDir, "known_hosts");
    fs.mkdirSync(this.sshDir, { recursive: true, mode: 0o700 });

    const saved = readJson(file, null);
    this.list = Array.isArray(saved) ? saved : [];
    if (!this.list.some((s) => s.id === "local")) {
      this.list.unshift({ id: "local", name: "This server", type: "local", description: "The machine running this dashboard", createdAt: new Date().toISOString() });
      this.#save();
    }
  }

  #save() {
    writeJson(this.file, this.list);
  }

  all() {
    return this.list.map((s) => ({ ...s }));
  }

  get(id) {
    return this.list.find((s) => s.id === id) || null;
  }

  validate(input, existing = null) {
    const str = (k) => (typeof input[k] === "string" ? input[k].trim() : "");
    const name = str("name");
    const description = str("description");
    if (!name || name.length > 60) throw new ValidationError("Server name is required (max 60 characters)");
    if (description.length > 200) throw new ValidationError("Description is too long (max 200 characters)");
    if (existing?.type === "local") return { name, description };

    const host = str("host");
    const user = str("user");
    const port = Number(input.port || 22);
    const keyPath = str("keyPath");
    if (!/^[A-Za-z0-9.-]+$/.test(host) && !/^\[?[0-9a-fA-F:]+\]?$/.test(host)) throw new ValidationError("Host must be a hostname or IP address");
    if (!/^[a-z_][a-z0-9_.-]*$/i.test(user) || user.length > 32) throw new ValidationError("SSH user is required (letters, digits, _ . -)");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError("Port must be 1–65535");
    if (keyPath) {
      if (!path.isAbsolute(keyPath)) throw new ValidationError("Key path must be absolute");
      try { fs.accessSync(keyPath, fs.constants.R_OK); } catch { throw new ValidationError(`Key file not readable: ${keyPath}`); }
    }
    return { name, description, type: "ssh", host, user, port, keyPath };
  }

  create(input) {
    const server = { id: randomUUID().slice(0, 8), ...this.validate({ ...input }), lastCheck: null, createdAt: new Date().toISOString() };
    this.list.push(server);
    this.#save();
    return { ...server };
  }

  update(id, input) {
    const existing = this.get(id);
    if (!existing) return null;
    const { lastCheck, ...saved } = existing;
    Object.assign(existing, this.validate({ ...saved, ...input }, existing), { updatedAt: new Date().toISOString() });
    this.#save();
    return { ...existing };
  }

  remove(id) {
    if (id === "local") throw new ValidationError("The local server cannot be deleted");
    const index = this.list.findIndex((s) => s.id === id);
    if (index < 0) return null;
    const [removed] = this.list.splice(index, 1);
    this.#save();
    return removed;
  }

  // Key used for a server: its own keyPath, else the dashboard's generated key if present.
  #identity(server) {
    if (server.keyPath) return server.keyPath;
    return fs.existsSync(this.keyPath) ? this.keyPath : null;
  }

  sshArgs(server, remoteCommand) {
    const identity = this.#identity(server);
    return [
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", `UserKnownHostsFile=${this.knownHosts}`,
      "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=30",
      "-o", "ServerAliveCountMax=4",
      "-p", String(server.port || 22),
      ...(identity ? ["-i", identity, "-o", "IdentitiesOnly=yes"] : []),
      `${server.user}@${server.host}`,
      remoteCommand,
    ];
  }

  // Run a short shell snippet on the server and collect its output.
  run(server, script, timeoutMs = CHECK_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const child = server.type === "local"
        ? spawn("/bin/bash", ["-s"], { stdio: ["pipe", "pipe", "pipe"] })
        : spawn("ssh", this.sshArgs(server, "bash -s"), { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.on("error", (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: err.message }); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code: signal === "SIGKILL" ? -1 : code, stdout, stderr: signal === "SIGKILL" ? `Timed out after ${timeoutMs / 1000}s` : stderr });
      });
      child.stdin.end(script);
    });
  }

  // Biggest folders directly under `dir` (same filesystem only), plus df for it.
  async diskUsage(id, dir) {
    const server = this.get(id);
    if (!server) return null;
    const target = dir || "/";
    if (!path.isAbsolute(target) || /[\0\n]/.test(target)) throw Object.assign(new Error("Folder must be an absolute path"), { status: 400 });
    const script = [
      `d=${shq(target)}`,
      `[ -d "$d" ] || { echo "NOT_A_DIR"; exit 0; }`,
      `df -Pk "$d" | awk 'NR==2 {print "DF", $2, $3, $4, $6}'`,
      // -x: stay on this filesystem; errors (permission denied) are expected and ignored.
      `timeout 60 nice -n 19 ionice -c3 du -x -k -d 1 "$d" 2>/dev/null | sort -rn | head -40 | sed 's/^/DU /'`,
      `for c in npm pm2 docker journalctl apt-get; do command -v "$c" >/dev/null 2>&1 && echo "HAS $c"; done`,
      `sudo -n true 2>/dev/null && echo "HAS sudo"`,
    ].join("\n");
    const { code, stdout, stderr } = await this.run(server, script, 90_000);
    if (code !== 0 && !stdout) throw Object.assign(new Error(stderr.trim().split("\n").pop() || "Could not read disk usage"), { status: 409 });
    if (stdout.includes("NOT_A_DIR")) throw Object.assign(new Error(`Not a folder on ${server.name}: ${target}`), { status: 404 });
    const result = { path: target, df: null, entries: [], total: null, tools: [] };
    for (const line of stdout.split("\n")) {
      const [kind, ...rest] = line.split(/\s+/);
      if (kind === "DF") {
        const [size, used, avail, mount] = rest;
        result.df = { sizeKb: Number(size), usedKb: Number(used), availKb: Number(avail), mount };
      } else if (kind === "DU") {
        const kb = Number(rest[0]);
        const p = line.replace(/^DU\s+\d+\s+/, "");
        if (p === target || p === target.replace(/\/+$/, "")) result.total = kb;
        else result.entries.push({ path: p, kb });
      } else if (kind === "HAS") {
        result.tools.push(rest[0]);
      }
    }
    result.tasks = CLEANUP_TASKS.filter((t) => result.tools.includes(t.tool) && (!t.sudo || result.tools.includes("sudo")))
      .map(({ id: taskId, label, description }) => ({ id: taskId, label, description }));
    return result;
  }

  // Run one of the fixed cleanup tasks; returns its output and the space it freed.
  async cleanup(id, taskId) {
    const server = this.get(id);
    if (!server) return null;
    const task = CLEANUP_TASKS.find((t) => t.id === taskId);
    if (!task) throw Object.assign(new Error("Unknown cleanup task"), { status: 400 });
    const script = [
      `free() { df -Pk / | awk 'NR==2 {print $4}'; }`,
      `before=$(free)`,
      `echo "__OUT__"`,
      `( ${task.command} ) 2>&1 | tail -30`,
      `status=\${PIPESTATUS[0]}`,
      `echo "__FREED__ $(( $(free) - before ))"`,
      `exit $status`,
    ].join("\n");
    const { code, stdout, stderr } = await this.run(server, script, 10 * 60_000);
    const out = stdout.split("__OUT__\n").pop() || "";
    const freedMatch = out.match(/__FREED__ (-?\d+)/);
    return {
      ok: code === 0,
      task: task.label,
      freedKb: freedMatch ? Math.max(0, Number(freedMatch[1])) : null,
      output: (out.replace(/__FREED__ -?\d+\s*$/, "").trim() || stderr.trim()).slice(-4000),
    };
  }

  async check(id) {
    const server = this.get(id);
    if (!server) return null;
    const started = Date.now();
    const { code, stdout, stderr } = await this.run(server, STATS_SCRIPT);
    const result = code === 0
      ? { ok: true, latencyMs: Date.now() - started - 1000, stats: parseStats(stdout), at: new Date().toISOString() }
      : { ok: false, error: (stderr || `exit code ${code}`).trim().split("\n").slice(-3).join(" "), at: new Date().toISOString() };
    server.lastCheck = result;
    this.#save();
    return result;
  }

  publicKey() {
    try {
      return fs.readFileSync(`${this.keyPath}.pub`, "utf8").trim();
    } catch {
      return null;
    }
  }

  generateKey() {
    if (!fs.existsSync(this.keyPath)) {
      execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", `deploy-control@${os.hostname()}`, "-f", this.keyPath], { stdio: "ignore" });
      fs.chmodSync(this.keyPath, 0o600);
    }
    return this.publicKey();
  }
}
