"use strict";
// Paths, settings and small helpers every part of ccim uses.
const fs = require("fs");
const os = require("os");
const path = require("path");

const VERSION = require("../package.json").version;
const DEFAULT_RELAY = "https://ccim.web3nomad.com";
const HOME = process.env.CCIM_HOME || path.join(os.homedir(), ".ccim");
const CONFIG = path.join(HOME, "config.json");
// Sessions on this machine join this channel by themselves: { "channel": "<name>", "enabled": true }. No file, no auto-join.
const AUTOJOIN = path.join(HOME, "autojoin.json");
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const env = (name, fallback) => Number(process.env[name] || fallback);
const T = {
  // Wait this long after the first message so a burst wakes the session once, not once per message.
  BATCH_MS: 2000,
  // Retry delays of a wake the session did not accept.
  RETRY_MS: (process.env.CCIM_RETRY_MS || "2000,10000,30000,60000,120000,300000").split(",").map(Number),
  // The daemon looks at the session files and the mail folders this often.
  SCAN_MS: env("CCIM_SCAN_MS", 2000),
  PING_MS: env("CCIM_PING_MS", 30000),
  CONNECT_MS: env("CCIM_CONNECT_MS", 20000),
  // A session that did nothing for this long (by ccim's own record, which its hooks keep): it is not woken (its
  // messages wait until it runs again), a name it got by auto-join is given up, and a record of a session in no
  // channel is forgotten.
  IDLE_MS: env("CCIM_IDLE_MS", 7 * 86400000),
  // A message this machine's session sent that is still not taken by a turn after this long: the sender is told
  // (attached to its next turn). Followed for SENT_KEEP_MS at most.
  NOTICE_MS: env("CCIM_NOTICE_MS", 180000),
  SENT_KEEP_MS: env("CCIM_SENT_KEEP_MS", 86400000),
  SENT_POLL_MS: env("CCIM_SENT_POLL_MS", 30000),
  // A wake no turn took within this long is reported to the sender as waiting.
  CONFIRM_MS: env("CCIM_CONFIRM_MS", 60000),
  // Messages attached to a turn that did not end within this long (it was interrupted) get the session woken again;
  // its next turn attaches them again.
  HAND_MS: env("CCIM_HAND_MS", 180000),
  // How long a restarted Claude Code background session gets to come up before the wake counts as failed.
  RESPAWN_MS: env("CCIM_RESPAWN_MS", 60000),
  // How often the daemon checks its own records for sessions that ended or did nothing for IDLE_MS, and for a
  // newer ccim.
  TIDY_MS: env("CCIM_TIDY_MS", 5 * 60000),
  UPDATE_CHECK_MS: env("CCIM_UPDATE_CHECK_MS", 6 * 3600000),
};

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };
const writeJson = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
};
const die = (msg) => { console.error(`[ccim] ${msg}`); process.exit(1); };
// EPERM: the process exists, but this one may not signal it (inside a sandbox, or another user's).
const alive = (pid) => { try { return !!pid && (process.kill(pid, 0), true); } catch (e) { return e.code === "EPERM"; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
// Codex thread ids are UUIDv7: threads started close together share the first characters, so their short form is
// the random end. Claude Code ids are random throughout; their short form is the start, as `claude agents` shows it.
const shortId = (host, sid) => (host === "codex" ? String(sid).replace(/-/g, "").slice(-8) : String(sid).slice(0, 8));
const slug = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
const newer = (a, b) => {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

const loadConfig = () => ({ channels: {}, ...readJson(CONFIG, {}) });
// What this machine holds to join a channel: its secret, or a join key it got for a channel invite.
const credOf = (config, channel) => {
  const c = config.channels[channel] || {};
  return c.secret ? { secret: c.secret } : c.key ? { key: c.key } : null;
};
// The relay of this machine: the address it reaches it at. Records of things on this relay (bindings, room
// memberships, channel secrets) store no address, so changing it here moves them all; things on another relay store
// that relay's address. `relayIn` reads where a record lives, `relayField` is what a record stores.
const relayOf = (config = loadConfig()) => (process.env.CCIM_RELAY || config.relay || DEFAULT_RELAY).replace(/\/$/, "");
const relayIn = (x) => x?.relay || relayOf();
const relayField = (addr) => (!addr || addr.replace(/\/$/, "") === relayOf() ? undefined : addr.replace(/\/$/, ""));
// Whether an address reaches this machine's relay, asked of the relays themselves: one relay can have several
// addresses. Returns the address a record should store: none for this machine's relay, else the address.
const relayIds = new Map();
const relayId = (addr) => {
  if (!relayIds.has(addr)) relayIds.set(addr, fetch(`${addr}/c/_relay`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).then((j) => j.id || null).catch(() => null));
  return relayIds.get(addr);
};
async function relayToStore(addr) {
  addr = addr.replace(/\/$/, "");
  if (addr === relayOf()) return undefined;
  const [a, b] = await Promise.all([relayId(addr), relayId(relayOf())]);
  return a && a === b ? undefined : addr;
}
const autoConfig = () => {
  const a = readJson(AUTOJOIN, null);
  return a?.enabled && a.channel ? a : null;
};

// Environment for the processes ccim starts (the daemon, Codex): never the identity of the session that started them.
function cleanEnv(extra = {}) {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (/^CLAUDE_CODE_|^CLAUDECODE$|^CODEX_(THREAD_ID|SANDBOX|COMPANION)|^CCIM_(SESSION|HOST)$/.test(k)) delete e[k];
  }
  return { ...e, ...extra };
}

// Appends one JSON line to a log under HOME/log, rotating it once it is too big. Never message text or credentials.
function appendLog(name, max, e) {
  const file = path.join(HOME, "log", name);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(file) && fs.statSync(file).size > max) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...e }) + "\n", { mode: 0o600 });
  } catch {}
}
// log/messages.jsonl: one line per event about a message between sessions on this machine: sent, received,
// waiting, failed, read. Ids, names, sessions, times and states only.
const MESSAGE_LOG = path.join(HOME, "log", "messages.jsonl");
const logEvent = (e) => appendLog("messages.jsonl", 5 * 1024 * 1024, e);
// log/daemon.jsonl: the daemon's connections, wakes and housekeeping. No tokens, no message text.
const daemonLog = (e) => appendLog("daemon.jsonl", 2 * 1024 * 1024, e);
const readLog = () => {
  const lines = [];
  for (const f of [`${MESSAGE_LOG}.1`, MESSAGE_LOG]) if (fs.existsSync(f)) lines.push(...fs.readFileSync(f, "utf8").split("\n").filter(Boolean));
  return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
};

module.exports = {
  fs, os, path, VERSION, DEFAULT_RELAY, HOME, CONFIG, AUTOJOIN, NAME, T,
  readJson, writeJson, die, alive, sleep, flag, shortId, slug, newer,
  loadConfig, credOf, relayOf, relayIn, relayField, relayId, relayToStore, autoConfig, cleanEnv, logEvent, daemonLog, readLog, MESSAGE_LOG,
};
