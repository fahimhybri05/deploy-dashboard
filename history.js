import fs from "fs";
import path from "path";
import { readJson, writeJson } from "./store.js";

const PERSIST_DEBOUNCE_MS = 1000;
// Stop writing a run's log past this size; the run itself keeps going.
const MAX_LOG_BYTES = 10 * 1024 * 1024; // per run; with 50 runs kept, at most ~500 MB

// Run metadata lives in deploy-history.json. Each run's output lives in its own
// file, data/logs/<id>.log, appended as it arrives, so it survives restarts.
export class DeployHistory {
  constructor(filePath, logsDir, getLimit) {
    this.filePath = filePath;
    this.logsDir = logsDir;
    this.getLimit = getLimit;
    this.persistTimer = null;
    fs.mkdirSync(logsDir, { recursive: true });
    this.runs = this.#load();
  }

  #load() {
    const saved = readJson(this.filePath, []);
    const runs = Array.isArray(saved) ? saved : [];
    let changed = false;

    for (const run of runs) {
      // Old format kept output inline as run.lines: move it to a log file.
      if (Array.isArray(run.lines)) {
        const file = this.logPath(run.id);
        const lines = run.lines.flatMap((l) => String(l).split("\n"));
        if (!fs.existsSync(file) && lines.length) fs.writeFileSync(file, lines.join("\n") + "\n");
        run.lineCount = lines.length;
        delete run.lines;
        changed = true;
      }
      run.targetId ??= "default";
      run.targetName ??= "Default";
      run.source ??= "webhook";
      run.lineCount ??= 0;

      // A run still "running" at startup was cut off by a crash or restart.
      if (run.status === "running") {
        run.status = "interrupted";
        run.finishedAt ??= new Date().toISOString();
        run.error = "Server restarted while this deploy was running";
        const note = `${new Date().toISOString()} [system] ${run.error}\n`;
        try { fs.appendFileSync(this.logPath(run.id), note); run.lineCount += 1; } catch { /* ignore */ }
        changed = true;
      }
    }

    if (changed) writeJson(this.filePath, runs);
    return runs;
  }

  logPath(id) {
    return path.join(this.logsDir, `${Number(id)}.log`);
  }

  #persist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try { writeJson(this.filePath, this.runs); } catch (err) { console.error(`history write failed: ${err.message}`); }
    }, PERSIST_DEBOUNCE_MS);
  }

  flushSync() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    writeJson(this.filePath, this.runs);
  }

  trim() {
    const limit = Math.max(1, Number(this.getLimit()) || 50);
    if (this.runs.length <= limit) return;
    const removed = this.runs.slice(limit);
    this.runs = this.runs.slice(0, limit);
    for (const run of removed) {
      try { fs.unlinkSync(this.logPath(run.id)); } catch { /* already gone */ }
    }
    this.flushSync();
  }

  create(meta) {
    const lastId = this.runs.reduce((max, r) => Math.max(max, r.id), 0);
    const run = {
      id: Math.max(Date.now(), lastId + 1),
      ...meta,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      exitCode: null,
      status: "running",
      error: null,
      lineCount: 0,
      logBytes: 0,
    };
    this.runs.unshift(run);
    this.trim();
    this.flushSync();
    return run;
  }

  appendLines(run, lines) {
    if (!lines.length) return;
    if (run.logBytes > MAX_LOG_BYTES) {
      if (!run.truncated) {
        run.truncated = true;
        fs.appendFileSync(this.logPath(run.id), `${new Date().toISOString()} [system] Log size limit reached; further output not saved\n`);
        run.lineCount += 1;
      }
      return;
    }
    const text = lines.join("\n") + "\n";
    fs.appendFileSync(this.logPath(run.id), text);
    run.lineCount += lines.length;
    run.logBytes += Buffer.byteLength(text);
    this.#persist();
  }

  finish(run, { status, exitCode = null, error = null }) {
    run.finishedAt = new Date().toISOString();
    run.durationMs = new Date(run.finishedAt) - new Date(run.startedAt);
    run.exitCode = exitCode;
    run.status = status;
    run.error = error;
    this.flushSync();
  }

  list() {
    return this.runs.map((run) => ({ ...run }));
  }

  get(id) {
    return this.runs.find((run) => run.id === id);
  }

  readLines(id, offset = 0) {
    try {
      const lines = fs.readFileSync(this.logPath(id), "utf8").split("\n");
      if (lines.at(-1) === "") lines.pop();
      return lines.slice(offset);
    } catch {
      return [];
    }
  }
}
