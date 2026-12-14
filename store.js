import fs from "fs";
import path from "path";

// Read a JSON file. A missing file returns the fallback; a corrupt file is
// copied aside (so it is never silently overwritten) and the fallback is used.
export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(file, aside); } catch { /* ignore */ }
    console.error(`Could not parse ${file} (${err.message}); copied it to ${aside}`);
    return fallback;
  }
}

// Atomic write: write a temp file, then rename over the target.
export function writeJson(file, data, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
  if (mode) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export class Settings {
  constructor(file, defaults) {
    this.file = file;
    const saved = readJson(file, {});
    this.data = { ...defaults, ...(saved && typeof saved === "object" ? saved : {}) };
  }

  get() {
    return { ...this.data };
  }

  update(patch) {
    Object.assign(this.data, patch);
    writeJson(this.file, this.data);
    return this.get();
  }
}

// Who did what from the dashboard (target edits, reruns, cancels, pauses).
export class Audit {
  constructor(file, limit = 500) {
    this.file = file;
    this.limit = limit;
    const saved = readJson(file, []);
    this.items = Array.isArray(saved) ? saved : [];
  }

  add(user, action, detail = "") {
    this.items.unshift({ at: new Date().toISOString(), user: user || "system", action, detail });
    this.items = this.items.slice(0, this.limit);
    writeJson(this.file, this.items);
  }

  list() {
    return this.items;
  }
}
