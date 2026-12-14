import { createHmac, randomUUID } from "crypto";
import os from "os";
import { readJson, writeJson } from "./store.js";

export const NOTIFY_EVENTS = ["started", "success", "failed", "cancelled", "server_alert"];
const TYPES = ["telegram", "discord", "custom"];
// Fields never sent back to the dashboard. Leaving one blank on edit keeps the saved value.
const SECRET_FIELDS = { telegram: ["botToken"], discord: ["webhookUrl"], custom: ["secret", "headers"] };
const SEND_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [1_000, 4_000];

// Internal deploy events (events.js) -> notification event names.
const EVENT_MAP = { start: "started", complete: "success", error: "failed", cancelled: "cancelled" };

const COLORS = { started: 0x8b9cff, success: 0x3fb950, failed: 0xf2555a, cancelled: 0x8a929e, server_alert: 0xf0883e, test: 0x56b6c9 };
const EMOJI = { started: "🚀", success: "✅", failed: "❌", cancelled: "⏹️", server_alert: "⚠️", test: "🔔" };

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const htmlEsc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function fmtDuration(ms) {
  if (ms == null) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function parseHeaders(text) {
  const headers = {};
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(":");
    if (sep <= 0) throw new ValidationError(`Header line must look like "Name: value": ${trimmed}`);
    const name = trimmed.slice(0, sep).trim();
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new ValidationError(`Invalid header name: ${name}`);
    headers[name] = trimmed.slice(sep + 1).trim();
  }
  return headers;
}

function checkUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new ValidationError(`${label} must be a valid URL`); }
  if (!["http:", "https:"].includes(url.protocol)) throw new ValidationError(`${label} must start with http:// or https://`);
  return url.toString();
}

// Turn a deploy event into a channel-neutral message.
function buildMessage(event, ctx, publicUrl) {
  const host = os.hostname();
  if (event === "test") {
    return {
      event, title: `${EMOJI.test} Test notification`, color: COLORS.test,
      fields: [["Server", host], ["Sent", new Date().toLocaleString()]],
      text: "Deploy Control can reach this channel.", url: publicUrl ? `${publicUrl}/dashboard/` : null, tail: [],
    };
  }
  if (event === "server_alert") {
    return {
      event, title: `${EMOJI.server_alert} Server alert: ${ctx.label} at ${Math.round(ctx.pct)}%`, color: COLORS.server_alert,
      fields: [["Server", host], ["Threshold", `${ctx.threshold}%`], ...(ctx.detail ? [["Details", ctx.detail]] : [])],
      text: ctx.hint || "", url: publicUrl ? `${publicUrl}/dashboard/#/server` : null, tail: [],
    };
  }

  const run = ctx.run || {};
  const pr = run.pr || {};
  const status = run.status === "timeout" ? "timed out" : run.status === "interrupted" ? "interrupted" : null;
  const verb = { started: "started", success: "succeeded", failed: status || "failed", cancelled: "cancelled" }[event];
  const fields = [];
  if (pr.title) fields.push(["Pull request", `#${pr.id} ${pr.title}${pr.author ? ` — ${pr.author}` : ""}`]);
  else fields.push(["Trigger", run.trigger]);
  if (pr.sourceBranch || pr.destBranch) fields.push(["Branch", `${pr.sourceBranch || "?"} → ${pr.destBranch || "?"}`]);
  if (!pr.title && run.requestedBy) fields.push(["Requested by", run.requestedBy]);
  if (event !== "started" && run.durationMs != null) fields.push(["Duration", fmtDuration(run.durationMs)]);
  if (event === "failed" && run.exitCode != null) fields.push(["Exit code", String(run.exitCode)]);
  if (event === "failed" && run.error && !/^Exit code/.test(run.error)) fields.push(["Reason", run.error]);
  fields.push(["Run", `#${run.id} on ${host}`]);

  // Last log lines, without timestamps, for failures only.
  const tail = event === "failed"
    ? (run.lines || []).slice(-15).map((l) => l.replace(/^\S+Z /, "").replace(/^\[deploy\] /, ""))
    : [];

  return {
    event,
    title: `${EMOJI[event]} Deploy ${verb}: ${run.targetName || run.targetId || "?"}`,
    color: COLORS[event],
    fields,
    text: "",
    url: publicUrl ? `${publicUrl}/dashboard/#/deployments?run=${run.id}` : pr.url || null,
    prUrl: pr.url || null,
    tail,
    run,
  };
}

const senders = {
  async telegram(ch, msg) {
    const lines = [`<b>${htmlEsc(msg.title)}</b>`];
    if (msg.text) lines.push(htmlEsc(msg.text));
    for (const [k, v] of msg.fields) lines.push(`<b>${htmlEsc(k)}:</b> ${htmlEsc(v)}`);
    if (msg.tail.length) lines.push(`<pre>${htmlEsc(clip(msg.tail.join("\n"), 1500))}</pre>`);
    const links = [];
    if (msg.url) links.push(`<a href="${htmlEsc(msg.url)}">Open in dashboard</a>`);
    if (msg.prUrl) links.push(`<a href="${htmlEsc(msg.prUrl)}">Pull request</a>`);
    if (links.length) lines.push(links.join(" · "));
    const body = {
      chat_id: ch.chatId,
      text: clip(lines.join("\n"), 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(ch.threadId ? { message_thread_id: Number(ch.threadId) } : {}),
    };
    return { url: `https://api.telegram.org/bot${ch.botToken}/sendMessage`, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  },

  async discord(ch, msg) {
    const description = [
      msg.text,
      msg.tail.length ? `\`\`\`\n${clip(msg.tail.join("\n"), 1000).replace(/```/g, "ʼʼʼ")}\n\`\`\`` : "",
      msg.prUrl ? `[Pull request](${msg.prUrl})` : "",
    ].filter(Boolean).join("\n");
    const body = {
      username: ch.username || "Deploy Control",
      ...(ch.mention && ["failed", "server_alert"].includes(msg.event) ? { content: ch.mention } : {}),
      embeds: [{
        title: clip(msg.title, 250),
        ...(msg.url ? { url: msg.url } : {}),
        color: msg.color,
        description: clip(description, 3500) || undefined,
        fields: msg.fields.slice(0, 10).map(([name, value]) => ({ name, value: clip(String(value), 1000), inline: String(value).length < 40 })),
        timestamp: new Date().toISOString(),
      }],
    };
    return { url: ch.webhookUrl, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  },

  async custom(ch, msg) {
    const payload = {
      event: msg.event,
      title: msg.title,
      text: [msg.text, ...msg.fields.map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join("\n"),
      fields: Object.fromEntries(msg.fields),
      url: msg.url,
      server: os.hostname(),
      sentAt: new Date().toISOString(),
      ...(msg.run ? { run: { ...msg.run, lines: undefined }, logTail: msg.tail } : {}),
    };
    const body = JSON.stringify(payload);
    const headers = { "Content-Type": "application/json", "User-Agent": "deploy-control", ...parseHeaders(ch.headers) };
    if (ch.secret) headers["X-Signature-256"] = `sha256=${createHmac("sha256", ch.secret).update(body).digest("hex")}`;
    return { url: ch.url, method: ch.method || "POST", headers, body };
  },
};

export class Notifier {
  constructor({ file, events, settings, log }) {
    this.file = file;
    this.settings = settings;
    this.log = log;
    const saved = readJson(file, []);
    this.channels = Array.isArray(saved) ? saved : [];

    events.subscribe((type, payload) => {
      const event = EVENT_MAP[type];
      if (event) this.dispatch(event, { run: payload });
    });
  }

  #save() {
    writeJson(this.file, this.channels, { mode: 0o600 });
  }

  #publicUrl() {
    return (this.settings.get().publicUrl || "").replace(/\/+$/, "");
  }

  #view(ch) {
    const out = { ...ch, secretsSet: {} };
    for (const field of SECRET_FIELDS[ch.type] || []) {
      out.secretsSet[field] = Boolean(ch[field]);
      out[field] = "";
    }
    return out;
  }

  list() {
    return this.channels.map((ch) => this.#view(ch));
  }

  get(id) {
    return this.channels.find((c) => c.id === id) || null;
  }

  #validate(input, existing = null) {
    const type = existing?.type || input.type;
    if (!TYPES.includes(type)) throw new ValidationError("Type must be telegram, discord or custom");
    const str = (k) => (typeof input[k] === "string" ? input[k].trim() : "");
    // Blank secret on edit = keep the saved one.
    const secret = (k) => str(k) || existing?.[k] || "";

    const name = str("name");
    if (!name || name.length > 60) throw new ValidationError("Name is required (max 60 characters)");
    const events = Array.isArray(input.events) ? input.events.filter((e) => NOTIFY_EVENTS.includes(e)) : [];
    if (!events.length) throw new ValidationError("Pick at least one event");
    const targets = Array.isArray(input.targets) ? input.targets.filter((t) => typeof t === "string").slice(0, 100) : [];
    const base = { name, type, enabled: input.enabled !== false, events, targets };

    if (type === "telegram") {
      const botToken = secret("botToken");
      const chatId = str("chatId");
      const threadId = str("threadId");
      if (!/^\d+:[\w-]{20,}$/.test(botToken)) throw new ValidationError("Bot token looks wrong (expected 123456:ABC… from @BotFather)");
      if (!/^(-?\d+|@[\w]{4,})$/.test(chatId)) throw new ValidationError("Chat ID must be a number (e.g. -1001234567890) or @channelname");
      if (threadId && !/^\d+$/.test(threadId)) throw new ValidationError("Topic ID must be a number");
      return { ...base, botToken, chatId, threadId };
    }
    if (type === "discord") {
      const webhookUrl = secret("webhookUrl");
      if (!/^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/.test(webhookUrl)) {
        throw new ValidationError("Discord webhook URL must look like https://discord.com/api/webhooks/…");
      }
      const username = str("username").slice(0, 80);
      const mention = str("mention").slice(0, 100);
      return { ...base, webhookUrl, username, mention };
    }
    const url = checkUrl(str("url"), "URL");
    const method = ["POST", "PUT"].includes(input.method) ? input.method : "POST";
    const headers = "headers" in input && str("headers") ? str("headers") : existing?.headers || "";
    parseHeaders(headers);
    const secretValue = secret("secret");
    return { ...base, url, method, headers, secret: secretValue };
  }

  create(input) {
    const ch = { id: randomUUID().slice(0, 8), ...this.#validate(input), lastResult: null, createdAt: new Date().toISOString() };
    this.channels.push(ch);
    this.#save();
    return this.#view(ch);
  }

  update(id, input) {
    const existing = this.get(id);
    if (!existing) return null;
    const { lastResult, secretsSet, ...saved } = existing;
    const clean = this.#validate({ ...saved, ...input, type: existing.type }, existing);
    // Explicit request to clear optional secrets.
    if (existing.type === "custom") {
      if (input.clearSecret) clean.secret = "";
      if (input.clearHeaders) clean.headers = "";
    }
    Object.assign(existing, clean, { updatedAt: new Date().toISOString() });
    this.#save();
    return this.#view(existing);
  }

  remove(id) {
    const index = this.channels.findIndex((c) => c.id === id);
    if (index < 0) return null;
    const [removed] = this.channels.splice(index, 1);
    this.#save();
    return removed;
  }

  async test(id) {
    const ch = this.get(id);
    if (!ch) return null;
    return this.#send(ch, buildMessage("test", {}, this.#publicUrl()), 1);
  }

  dispatch(event, ctx) {
    const targetId = ctx.run?.targetId;
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.events.includes(event)) continue;
      if (targetId && ch.targets?.length && !ch.targets.includes(targetId)) continue;
      const msg = buildMessage(event, ctx, this.#publicUrl());
      this.#send(ch, msg).catch(() => { /* recorded in lastResult */ });
    }
  }

  async #send(ch, msg, attempts = RETRY_DELAYS_MS.length + 1) {
    const req = await senders[ch.type](ch, msg);
    let result;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const res = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (res.ok) {
          result = { ok: true, status: res.status };
          break;
        }
        const text = (await res.text().catch(() => "")).slice(0, 300);
        result = { ok: false, status: res.status, error: `HTTP ${res.status}${text ? `: ${text}` : ""}` };
        if (res.status < 500 && res.status !== 429) break; // our mistake; retrying won't help
        const retryAfter = Number(res.headers.get("retry-after"));
        if (attempt < attempts - 1) await sleep(retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : RETRY_DELAYS_MS[attempt]);
      } catch (err) {
        result = { ok: false, error: err.name === "TimeoutError" ? "Timed out after 10s" : err.message };
        if (attempt < attempts - 1) await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }

    // Never record a URL that may contain a token.
    if (result.error && ch.botToken) result.error = result.error.split(ch.botToken).join("***");
    ch.lastResult = { ...result, event: msg.event, at: new Date().toISOString() };
    try { this.#save(); } catch { /* ignore */ }
    if (!result.ok) this.log(`Notification "${ch.name}" (${ch.type}) failed for ${msg.event}: ${result.error}`);
    return ch.lastResult;
  }
}
