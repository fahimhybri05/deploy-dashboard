import { randomUUID } from "crypto";
import { readJson, writeJson } from "./store.js";

export const PROJECT_COLORS = ["#6d7cff", "#22a2c3", "#2fa36b", "#d08a1d", "#d4574e", "#a05cd6", "#c2508f", "#6b7785"];

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// A project groups the environments (deploy targets) of one application/repository.
export class Projects {
  constructor(file, seed) {
    this.file = file;
    const saved = readJson(file, null);
    if (Array.isArray(saved)) {
      this.list = saved;
    } else {
      const now = new Date().toISOString();
      this.list = [{ ...seed, createdAt: now, updatedAt: now }];
      this.#save();
    }
  }

  #save() {
    writeJson(this.file, this.list);
  }

  all() {
    return this.list.map((p) => ({ ...p }));
  }

  get(id) {
    return this.list.find((p) => p.id === id) || null;
  }

  validate(input) {
    const str = (k) => (typeof input[k] === "string" ? input[k].trim() : "");
    const name = str("name");
    const description = str("description");
    const repoSlug = str("repoSlug");
    const color = PROJECT_COLORS.includes(input.color) ? input.color : PROJECT_COLORS[0];
    if (!name || name.length > 60) throw new ValidationError("Project name is required (max 60 characters)");
    if (description.length > 300) throw new ValidationError("Description is too long (max 300 characters)");
    if (repoSlug && !/^[\w.-]+\/[\w.-]+$/.test(repoSlug)) throw new ValidationError("Repository must look like workspace/repo-slug");
    return { name, description, repoSlug, color };
  }

  create(input) {
    const now = new Date().toISOString();
    const project = { id: randomUUID().slice(0, 8), ...this.validate(input), createdAt: now, updatedAt: now };
    this.list.push(project);
    this.#save();
    return { ...project };
  }

  update(id, input) {
    const existing = this.get(id);
    if (!existing) return null;
    Object.assign(existing, this.validate({ ...existing, ...input }), { updatedAt: new Date().toISOString() });
    this.#save();
    return { ...existing };
  }

  remove(id) {
    const index = this.list.findIndex((p) => p.id === id);
    if (index < 0) return null;
    const [removed] = this.list.splice(index, 1);
    this.#save();
    return removed;
  }
}
