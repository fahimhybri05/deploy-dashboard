import fs from "fs";
import path from "path";

const LOG_FILE = path.join(process.cwd(), "webhook.log");
// Rotate webhook.log to webhook.log.1 once it passes this size.
const MAX_LOG_BYTES = 10 * 1024 * 1024;

let size = 0;
try {
  size = fs.statSync(LOG_FILE).size;
} catch { /* no log yet */ }

export function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  process.stdout.write(line);

  const bytes = Buffer.byteLength(line);
  if (size + bytes > MAX_LOG_BYTES) {
    try { fs.renameSync(LOG_FILE, `${LOG_FILE}.1`); } catch { /* ignore */ }
    size = 0;
  }
  size += bytes;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* never let logging crash the server */ }
}
