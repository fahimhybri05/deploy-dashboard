import { scryptSync, randomBytes, timingSafeEqual, createHash, randomUUID } from "crypto";
import { readJson, writeJson } from "./store.js";

export const ROLES = ["viewer", "deployer", "admin"];
const RANK = { viewer: 1, deployer: 2, admin: 3 };
const SESSION_COOKIE = "dc_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // sliding: renewed on use
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

class ValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(String(password), Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

const hashToken = (token) => createHash("sha256").update(token).digest("hex");

// Dashboard accounts. The .env DASHBOARD_USER / DASHBOARD_PASSWORD always
// works as an admin login too, so you can't lock yourself out.
export class Users {
  constructor(file, envAdmin) {
    this.file = file;
    this.envAdmin = envAdmin?.username && envAdmin?.password ? envAdmin : null;
    const saved = readJson(file, null);
    this.list = Array.isArray(saved) ? saved : [];
    if (this.envAdmin && !this.list.some((u) => u.username === this.envAdmin.username)) {
      this.list.unshift({
        id: randomUUID().slice(0, 8),
        username: this.envAdmin.username,
        name: "Administrator",
        role: "admin",
        passwordHash: hashPassword(this.envAdmin.password),
        disabled: false,
        fromEnv: true,
        createdAt: new Date().toISOString(),
      });
      this.#save();
    }
  }

  get enabled() {
    return this.list.length > 0;
  }

  #save() {
    writeJson(this.file, this.list, { mode: 0o600 });
  }

  #view(u) {
    const { passwordHash, ...rest } = u;
    return rest;
  }

  all() {
    return this.list.map((u) => this.#view(u));
  }

  get(id) {
    return this.list.find((u) => u.id === id) || null;
  }

  public(id) {
    const u = this.get(id);
    return u ? this.#view(u) : null;
  }

  authenticate(username, password) {
    const user = this.list.find((u) => u.username === String(username || "").trim());
    if (!user || user.disabled) return null;
    const envOk = this.envAdmin && user.fromEnv && safeEqual(username, this.envAdmin.username) && safeEqual(password, this.envAdmin.password);
    if (!envOk && !verifyPassword(password, user.passwordHash)) return null;
    return user;
  }

  touchLogin(id) {
    const u = this.get(id);
    if (!u) return;
    u.lastLoginAt = new Date().toISOString();
    this.#save();
  }

  #validate(input, existing) {
    const str = (k) => (typeof input[k] === "string" ? input[k].trim() : "");
    const out = {};
    if (!existing || "username" in input) {
      const username = str("username");
      if (!/^[a-z0-9_.-]{3,32}$/i.test(username)) throw new ValidationError("Username: 3–32 letters, digits, _ . -");
      if (this.list.some((u) => u.username.toLowerCase() === username.toLowerCase() && u.id !== existing?.id)) {
        throw new ValidationError("That username is taken");
      }
      out.username = username;
    }
    if (!existing || "name" in input) {
      const name = str("name");
      if (name.length > 60) throw new ValidationError("Name is too long (max 60)");
      out.name = name;
    }
    if (!existing || "role" in input) {
      if (!ROLES.includes(input.role)) throw new ValidationError("Role must be viewer, deployer or admin");
      out.role = input.role;
    }
    if ("disabled" in input) out.disabled = Boolean(input.disabled);
    if (!existing || input.password) {
      const password = String(input.password || "");
      if (password.length < 10) throw new ValidationError("Password must be at least 10 characters");
      if (password.length > 200) throw new ValidationError("Password is too long");
      out.passwordHash = hashPassword(password);
    }
    return out;
  }

  // Keep at least one active admin.
  #assertAdminLeft(changingId, next) {
    const admins = this.list.filter((u) => {
      const merged = u.id === changingId ? { ...u, ...next } : u;
      return merged && !merged.disabled && merged.role === "admin";
    });
    if (!admins.length) throw new ValidationError("There must be at least one active admin", 409);
  }

  create(input) {
    const user = { id: randomUUID().slice(0, 8), ...this.#validate(input, null), disabled: false, createdAt: new Date().toISOString() };
    this.list.push(user);
    this.#save();
    return this.#view(user);
  }

  update(id, input) {
    const existing = this.get(id);
    if (!existing) return null;
    const next = this.#validate(input, existing);
    this.#assertAdminLeft(id, next);
    Object.assign(existing, next, { updatedAt: new Date().toISOString() });
    this.#save();
    return this.#view(existing);
  }

  remove(id) {
    const index = this.list.findIndex((u) => u.id === id);
    if (index < 0) return null;
    this.#assertAdminLeft(id, { disabled: true });
    const [removed] = this.list.splice(index, 1);
    this.#save();
    return removed;
  }

  changeOwnPassword(id, current, next) {
    const user = this.get(id);
    if (!user) throw new ValidationError("User not found", 404);
    if (!verifyPassword(current, user.passwordHash) && !(user.fromEnv && this.envAdmin && safeEqual(current, this.envAdmin.password))) {
      throw new ValidationError("Current password is wrong", 403);
    }
    Object.assign(user, this.#validate({ password: next }, user));
    this.#save();
  }
}

// Login sessions, stored hashed in data/sessions.json so restarts don't log people out.
export class Sessions {
  constructor(file) {
    this.file = file;
    const saved = readJson(file, {});
    this.map = new Map(Object.entries(saved && typeof saved === "object" ? saved : {}));
    this.timer = null;
    this.#prune();
  }

  #prune() {
    const nowMs = Date.now();
    for (const [key, s] of this.map) if (s.expiresAt < nowMs) this.map.delete(key);
  }

  #persist() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#prune();
      try { writeJson(this.file, Object.fromEntries(this.map), { mode: 0o600 }); } catch { /* ignore */ }
    }, 1000);
    this.timer.unref();
  }

  create(userId, meta = {}) {
    const token = randomBytes(32).toString("base64url");
    this.map.set(hashToken(token), { userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS, ...meta });
    this.#persist();
    return token;
  }

  get(token) {
    if (!token) return null;
    const key = hashToken(token);
    const s = this.map.get(key);
    if (!s) return null;
    if (s.expiresAt < Date.now()) {
      this.map.delete(key);
      this.#persist();
      return null;
    }
    // Renew at most once an hour to limit writes.
    if (s.expiresAt - Date.now() < SESSION_TTL_MS - 3600_000) {
      s.expiresAt = Date.now() + SESSION_TTL_MS;
      this.#persist();
    }
    return s;
  }

  destroy(token) {
    if (token && this.map.delete(hashToken(token))) this.#persist();
  }

  destroyUser(userId) {
    for (const [key, s] of this.map) if (s.userId === userId) this.map.delete(key);
    this.#persist();
  }
}

function readCookie(req, name) {
  for (const part of (req.get("cookie") || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

export function sessionCookie(req, token, maxAgeSec) {
  return [
    `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ""}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
    ...(req.secure ? ["Secure"] : []),
  ].join("; ");
}

export const SESSION_MAX_AGE_SEC = SESSION_TTL_MS / 1000;
export const sessionToken = (req) => readCookie(req, SESSION_COOKIE);

// Who is calling: a session cookie (the dashboard) or Basic Auth (scripts, curl).
export function authenticate({ users, sessions }) {
  return (req, res, next) => {
    const session = sessions.get(sessionToken(req));
    if (session) {
      const user = users.get(session.userId);
      if (user && !user.disabled) {
        req.user = users.public(user.id);
        req.authUser = user.username;
        return next();
      }
    }
    const header = req.get("authorization") || "";
    const [scheme, encoded] = header.split(" ");
    if (scheme === "Basic" && encoded) {
      const decoded = Buffer.from(encoded, "base64").toString();
      const sep = decoded.indexOf(":");
      const user = sep > 0 ? users.authenticate(decoded.slice(0, sep), decoded.slice(sep + 1)) : null;
      if (user) {
        req.user = users.public(user.id);
        req.authUser = user.username;
        return next();
      }
    }
    // Pages go to the login screen; API calls get JSON.
    if (req.method === "GET" && (req.get("accept") || "").includes("text/html")) {
      return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    res.status(401).json({ error: "Sign in required" });
  };
}

export function need(role) {
  return (req, res, next) => {
    if (RANK[req.user?.role] >= RANK[role]) return next();
    res.status(403).json({ error: `This needs the ${role} role (you are ${req.user?.role || "signed out"})` });
  };
}

// Simple per-IP limiter for failed logins.
export class LoginLimiter {
  constructor() {
    this.map = new Map();
  }

  blocked(ip) {
    const e = this.map.get(ip);
    if (!e) return 0;
    if (e.resetAt < Date.now()) {
      this.map.delete(ip);
      return 0;
    }
    return e.count >= LOGIN_MAX_FAILURES ? Math.ceil((e.resetAt - Date.now()) / 1000) : 0;
  }

  fail(ip) {
    const e = this.map.get(ip);
    if (!e || e.resetAt < Date.now()) this.map.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
    else e.count++;
  }

  reset(ip) {
    this.map.delete(ip);
  }
}
