import os from "os";
import fs from "fs";
import path from "path";

const SAMPLE_MS = 5000;
const HISTORY_SAMPLES = 120; // 10 minutes at 5s
const PSEUDO_FS = new Set(["proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "squashfs", "securityfs", "pstore", "debugfs", "tracefs", "mqueue", "hugetlbfs", "fusectl", "configfs", "bpf", "autofs", "binfmt_misc", "nsfs", "ramfs", "efivarfs"]);

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

// RAM from /proc/meminfo: "used" = MemTotal - MemAvailable (excludes reclaimable cache).
function memory() {
  try {
    const info = {};
    for (const line of fs.readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const m = /^(\w+):\s+(\d+)/.exec(line);
      if (m) info[m[1]] = Number(m[2]) * 1024;
    }
    const total = info.MemTotal;
    const available = info.MemAvailable ?? info.MemFree;
    return {
      total,
      used: total - available,
      available,
      swapTotal: info.SwapTotal || 0,
      swapUsed: (info.SwapTotal || 0) - (info.SwapFree || 0),
    };
  } catch {
    const total = os.totalmem();
    return { total, used: total - os.freemem(), available: os.freemem(), swapTotal: 0, swapUsed: 0 };
  }
}

function mounts() {
  try {
    return fs.readFileSync("/proc/mounts", "utf8").split("\n").filter(Boolean).map((line) => {
      const [device, mountPoint, type] = line.split(" ");
      return { device, mountPoint: mountPoint.replace(/\\040/g, " "), type };
    }).filter((m) => !PSEUDO_FS.has(m.type));
  } catch {
    return [];
  }
}

// Disk usage for the filesystems that hold "/" and every given path.
function disks(paths) {
  const all = mounts();
  const chosen = new Map();
  for (const p of ["/", ...paths]) {
    let real = p;
    try { real = fs.realpathSync(p); } catch { /* use as given */ }
    let best = null;
    for (const m of all) {
      const mp = m.mountPoint;
      const inside = real === mp || real.startsWith(mp.endsWith("/") ? mp : `${mp}/`);
      if (inside && (!best || mp.length > best.mountPoint.length)) best = m;
    }
    const key = best?.mountPoint || "/";
    if (!chosen.has(key)) chosen.set(key, { mountPoint: key, device: best?.device || "", type: best?.type || "", usedBy: [] });
    const usedBy = chosen.get(key).usedBy;
    if (p !== "/" && !usedBy.includes(p)) usedBy.push(p);
  }
  const result = [];
  for (const d of chosen.values()) {
    try {
      const s = fs.statfsSync(d.mountPoint);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize; // space available to non-root users
      const used = total - s.bfree * s.bsize;
      result.push({ ...d, total, used, free, usedPct: total ? (used / (used + free)) * 100 : 0 });
    } catch { /* unreadable mount */ }
  }
  return result;
}

const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // at most one alert per metric per hour
const DISK_CHECK_EVERY = 12; // samples (1 minute)

export class SystemMonitor {
  // getThresholds() -> { cpu, mem, disk } in %, 0 = off. onAlert({ key, label, pct, threshold, detail, hint })
  constructor(getPaths, { getThresholds = null, onAlert = null } = {}) {
    this.getPaths = getPaths;
    this.getThresholds = getThresholds;
    this.onAlert = onAlert;
    this.alerts = {};
    this.samples = 0;
    this.history = [];
    this.last = cpuTimes();
    this.cpuPct = null;
    this.timer = setInterval(() => this.#sample(), SAMPLE_MS);
    this.timer.unref();
    setTimeout(() => this.#sample(), 1000).unref();
  }

  #sample() {
    const nowTimes = cpuTimes();
    const dTotal = nowTimes.total - this.last.total;
    const dIdle = nowTimes.idle - this.last.idle;
    this.last = nowTimes;
    if (dTotal > 0) this.cpuPct = Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100));
    const mem = memory();
    this.history.push({
      t: Date.now(),
      cpu: this.cpuPct == null ? null : Math.round(this.cpuPct * 10) / 10,
      mem: Math.round((mem.used / mem.total) * 1000) / 10,
    });
    if (this.history.length > HISTORY_SAMPLES) this.history.shift();
    this.samples++;
    try { this.#checkAlerts(mem); } catch { /* never break sampling */ }
  }

  #checkAlerts(mem) {
    if (!this.onAlert || !this.getThresholds) return;
    const th = this.getThresholds();
    // CPU must stay high for 5 minutes (builds spike it briefly); memory for 1 minute.
    this.#track("cpu", this.cpuPct, th.cpu, 60, "CPU", `load ${os.loadavg().map((v) => v.toFixed(2)).join(" / ")} on ${os.cpus().length} cores`, "CPU has been above the threshold for 5 minutes.");
    this.#track("mem", (mem.used / mem.total) * 100, th.mem, 12, "Memory",
      `${(mem.used / 2 ** 30).toFixed(1)} GB of ${(mem.total / 2 ** 30).toFixed(1)} GB used`, "Memory has been above the threshold for 1 minute.");
    if (this.samples % DISK_CHECK_EVERY === 1) {
      for (const d of disks(this.getPaths().filter((p) => p && path.isAbsolute(p)))) {
        this.#track(`disk:${d.mountPoint}`, d.usedPct, th.disk, 1, `Disk ${d.mountPoint}`,
          `${(d.free / 2 ** 30).toFixed(1)} GB free of ${(d.total / 2 ** 30).toFixed(1)} GB`, "Free up space before deploys start failing.");
      }
    }
  }

  #track(key, pct, threshold, needed, label, detail, hint) {
    if (!threshold || pct == null) return;
    const st = (this.alerts[key] ??= { count: 0, lastAt: 0 });
    if (pct < threshold) {
      st.count = 0;
      return;
    }
    st.count++;
    if (st.count >= needed && Date.now() - st.lastAt > ALERT_COOLDOWN_MS) {
      st.lastAt = Date.now();
      this.onAlert({ key, label, pct, threshold, detail, hint });
    }
  }

  snapshot() {
    const mem = memory();
    const proc = process.memoryUsage();
    return {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      cores: os.cpus().length,
      cpuModel: os.cpus()[0]?.model?.trim() || "",
      cpu: this.cpuPct,
      loadavg: os.loadavg(),
      memory: { ...mem, usedPct: (mem.used / mem.total) * 100 },
      disks: disks(this.getPaths().filter((p) => p && path.isAbsolute(p))),
      uptime: os.uptime(),
      process: { rss: proc.rss, uptime: process.uptime(), node: process.version },
      sampleMs: SAMPLE_MS,
      history: this.history,
      serverTime: new Date().toISOString(),
    };
  }
}
