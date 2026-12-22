"use strict";
// What Claude Code and Codex themselves record about their sessions, and how a session is woken (Claude Code, Codex,
// OpenClaw).
const { fs, os, path, HOME, NAME, readJson, slug, shortId, cleanEnv, credOf, loadConfig, relayOf, autoConfig } = require("./base");
const { spawnSync } = require("child_process");
const { allSessions, saveSession, newSession, sessionFile, bindingsOf, bindingApi, api } = require("./sessions");
const mail = require("./mail");

// ---- Their own records -------------------------------------------------------------------------------------------
// Claude Code's background sessions, including finished ones. Null when the list could not be read, so a failure is
// never taken to mean that every session was removed.
function claudeAgents() {
  const r = spawnSync(process.env.CCIM_CLAUDE || "claude", ["agents", "--json", "--all"], { encoding: "utf8", timeout: 4000, env: cleanEnv() });
  try {
    const list = JSON.parse(r.stdout);
    return r.status === 0 && Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

// The same list without blocking: the daemon reads it on its loop.
function claudeAgentsAsync() {
  return new Promise((resolve) => {
    require("child_process").execFile(process.env.CCIM_CLAUDE || "claude", ["agents", "--json", "--all"], { encoding: "utf8", timeout: 10000, maxBuffer: 16 << 20, env: cleanEnv() }, (e, stdout) => {
      try {
        const list = JSON.parse(stdout);
        resolve(!e && Array.isArray(list) ? list : null);
      } catch {
        resolve(null);
      }
    });
  });
}

// Codex keeps its threads in a SQLite file. Read only. `.ok`: the records were read, so a thread missing from them
// was never saved by Codex.
function codexThreads(ids) {
  const file = process.env.CCIM_CODEX_STATE || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "state_5.sqlite");
  if (!fs.existsSync(file)) return new Map();
  if (!ids.length) return Object.assign(new Map(), { ok: true });
  try {
    // node:sqlite still prints an ExperimentalWarning; hooks must stay quiet.
    const emit = process.emitWarning;
    process.emitWarning = (w, ...rest) => (/SQLite/.test(String(w)) ? undefined : emit.call(process, w, ...rest));
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(`select * from threads where id in (${ids.map(() => "?").join(",")})`).all(...ids);
    db.close();
    return Object.assign(new Map(rows.map((r) => [r.id, { ...r }])), { ok: true });
  } catch {
    return new Map();
  }
}

function nativeName(host, sid) {
  if (host === "codex") return codexThreads([sid]).get(sid)?.name || undefined;
  return (claudeAgents() || []).find((a) => a.sessionId === sid)?.name;
}

// Codex threads that are a tool of something else, not a session of their own: subagents and one-off `codex exec` runs.
const isHelperSource = (t) => /subagent|^exec$/.test(t?.source || "");

// A Codex thread joins the auto-join channel by itself only when it is a conversation of its own: Codex saved it,
// a person typed in it, it is not archived, and it is not a tool of something else (a subagent, a one-off
// `codex exec`, a review a Claude Code session asked for: those carry the Claude session's id in their environment).
function codexJoinsByItself(sid) {
  if (process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDECODE) return false;
  const t = codexThreads([sid]).get(sid);
  return !!t && !t.archived && !isHelperSource(t) && t.has_user_event !== 0;
}

// Joins the auto-join channel under the session's own name, never taking a name another session holds.
async function autoJoin(sid, s) {
  const auto = autoConfig();
  if (!auto || s.autoOff || s.bindings[auto.channel]) return;
  if (s.host === "codex" && !codexJoinsByItself(sid)) return;
  const config = loadConfig();
  const cred = credOf(config, auto.channel);
  if (!cred) return;
  const relay = relayOf(config);
  const base = slug(s.name) || `${s.host}-${shortId(s.host, sid)}`;
  for (const handle of [base, `${base.slice(0, 27)}-${String(sid).replace(/-/g, "").slice(-4)}`]) {
    const res = await api({ relay, channel: auto.channel, ...cred }, "POST", "join", { handle, ifAbsent: true, mustExist: true }, 4000).catch(() => null);
    if (res?.status === 200) {
      s.bindings[auto.channel] = { relay, handle, token: res.token, auto: true };
      saveSession(sid, s);
      return;
    }
    if (res?.status !== 409) return;
  }
}

// `ccim spawn` takes the new session's name before Codex starts and leaves it in spawn/<name>.pending.json. The
// thread's first hook (or spawn itself, whichever comes first) claims it, so the thread never joins under another name.
function claimSpawn(sid) {
  const name = process.env.CCIM_SPAWN;
  if (!NAME.test(name || "")) return null;
  const pending = path.join(HOME, "spawn", `${name}.pending.json`);
  const claimed = `${pending}.${sid}`;
  try { fs.renameSync(pending, claimed); } catch { return null; }
  const p = readJson(claimed, null);
  fs.rmSync(claimed, { force: true });
  if (!p) return null;
  const s = { host: "codex", name, cwd: p.cwd, inbox: null, seenAt: Date.now(), autoOff: false, bindings: { [p.channel]: { relay: p.relay, handle: name, token: p.token } } };
  saveSession(sid, s);
  return s;
}

// A Claude Code background session reopened under a new session id (a restart, `claude --bg --resume`) keeps its
// name. It takes over what earlier sessions of that name held once they no longer run: their names in each channel,
// their mail and their rooms. A name it got by itself in the meantime (auto-join with a suffix) gives way.
async function adoptByName(sid, s) {
  const name = nativeName("claude", sid);
  if (!name) return s;
  const { roomsFile } = require("./rooms");
  for (const [old, o] of allSessions()) {
    if (old === sid || o.host !== "claude" || o.name !== name) continue;
    if (await socketAlive(o.inbox?.socket)) continue;
    s ||= newSession("claude");
    for (const [channel, b] of Object.entries(o.bindings)) {
      const mine = s.bindings[channel];
      if (mine && !mine.auto) continue;
      if (mine && mine.handle !== b.handle) await api(bindingApi(mine, channel), "POST", "leave", null, 5000).catch(() => {});
      s.bindings[channel] = b;
    }
    s.autoOff ||= o.autoOff;
    if (fs.existsSync(roomsFile(old)) && !fs.existsSync(roomsFile(sid))) fs.renameSync(roomsFile(old), roomsFile(sid));
    mail.move(old, sid);
    fs.rmSync(sessionFile(old), { force: true });
  }
  return s;
}

// ---- Waking a session --------------------------------------------------------------------------------------------
// Only a fixed notice goes into a session, never message text: Claude Code frames anything posted to its inbox as a
// request from one of the user's own sessions, and Codex runs a queued message as if the user typed it. A peer's words
// must not get that trust. The session's prompt hook then attaches the messages, marked as another agent's, or
// stops the turn when there is nothing left to hand over. Without hooks, the notice says to run `ccim inbox`.
const WAKE_PREFIX = "[ccim]";
const WAKE_TEXT = (what) => `${WAKE_PREFIX} ${what}. They are attached below; if they are not, run \`ccim inbox\` to read them.`;

// Claude Code sessions have an inbox socket that a local process can post to; a post starts a turn even when idle,
// and waits until the turn running now ends.
function postToInbox(socket, token, text) {
  return new Promise((resolve) => {
    const c = require("net").createConnection(socket.replace(/^uds:/, ""));
    const done = (ok) => { clearTimeout(timer); c.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), 5000);
    c.on("error", () => done(false));
    c.on("connect", () => {
      const lines = [token && JSON.stringify({ type: "auth", token }), JSON.stringify({ type: "user", message: { role: "user", content: text } })];
      c.end(lines.filter(Boolean).join("\n") + "\n", () => done(true));
    });
  });
}

// True while a process is accepting connections on the socket. Connecting and closing at once delivers nothing.
function socketAlive(socket) {
  return new Promise((resolve) => {
    if (!socket) return resolve(false);
    const c = require("net").createConnection(socket.replace(/^uds:/, ""));
    const done = (ok) => { clearTimeout(timer); c.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), 3000);
    c.on("connect", () => done(true));
    c.on("error", () => done(false));
  });
}

// Puts text into a Codex thread and asks the local Codex daemon to run it (`--resume`), so a thread nobody has open
// still takes a turn. Returns { state, reason }: "received" (queued and the thread runs it), "waiting" (queued, but
// Codex could not start the thread: it runs when the thread is next opened) or "failed" (not queued).
function codexQueue(thread, text) {
  const r = spawnSync(process.env.CCIM_CODEX || "codex", ["queue", "--resume", "--thread", thread, "--message", text], { encoding: "utf8", timeout: 30000, env: cleanEnv() });
  const err = (r.stderr || r.error?.message || "").trim();
  const ok = r.status === 0 && !/^Error:/m.test(err);
  return { state: !ok ? "failed" : /resume|warn/i.test(err) ? "waiting" : "received", reason: err || undefined };
}

// ---- OpenClaw ----------------------------------------------------------------------------------------------------
// An OpenClaw session (for example the agent behind a Feishu group) is named by its session key, which survives a
// reset; the session id it maps to changes then, so it is looked up at every wake. `openclaw agent` runs one turn in
// that session through the Gateway and blocks until the turn ends, so it runs detached: the wake counts as received
// when the command has not failed within a few seconds. The reply is not delivered anywhere: the turn answers with
// its own tools, as it does for any other event.
const openclawEnv = (bin) => ({ ...cleanEnv(), PATH: `${path.dirname(bin)}:${process.env.PATH || "/usr/bin:/bin"}` });
// Asynchronous: the daemon keeps serving its connections while OpenClaw answers.
function openclawSessionId(o) {
  return new Promise((resolve) => {
    require("child_process").execFile(o.bin, ["sessions", "--agent", o.agent, "--json", "--limit", "all"], { encoding: "utf8", timeout: 30000, maxBuffer: 16 << 20, env: openclawEnv(o.bin) }, (e, stdout) => {
      try {
        const d = JSON.parse(stdout);
        resolve((Array.isArray(d) ? d : d.sessions || []).find((x) => x.key === o.key)?.sessionId || null);
      } catch {
        resolve(null);
      }
    });
  });
}
async function openclawWake(o, text) {
  const id = await openclawSessionId(o);
  if (!id) return { state: "failed", reason: `OpenClaw has no session "${o.key}" for agent "${o.agent}"` };
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    let err = "";
    const p = spawn(o.bin, ["agent", "--agent", o.agent, "--session-id", id, "--message", text, "--json"], { env: openclawEnv(o.bin), stdio: ["ignore", "ignore", "pipe"], detached: true });
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    const done = (r) => { clearTimeout(t); p.stderr.removeAllListeners(); p.stderr.destroy(); p.unref(); resolve(r); };
    const t = setTimeout(() => done({ state: "received" }), Number(process.env.CCIM_OPENCLAW_ACCEPT_MS || 8000));
    p.on("error", (e) => done({ state: "failed", reason: e.message }));
    p.on("exit", (code) => done(code === 0 ? { state: "received" } : { state: "failed", reason: err.trim().split("\n").slice(-3).join(" ") || `openclaw exited with ${code}` }));
  });
}
// The openclaw command on PATH, as a full path the daemon (which runs with a service's PATH) can use.
function findOpenclaw() {
  for (const d of (process.env.PATH || "").split(":")) {
    const f = path.join(d, "openclaw");
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return null;
}

// Restarts a stopped Claude Code background session in place: the same session id and transcript, a new process.
// Never `claude --bg --resume`: that starts a copy when the session is still running.
function claudeRespawn(id) {
  return new Promise((resolve) => {
    require("child_process").execFile(process.env.CCIM_CLAUDE || "claude", ["respawn", id], { encoding: "utf8", timeout: 30000, env: cleanEnv() }, (e, stdout, stderr) => {
      resolve(e ? { ok: false, reason: `claude respawn failed: ${String(stderr || e.message).trim().split("\n").pop().slice(0, 200)}` } : { ok: true });
    });
  });
}

async function wake(s, sid, text) {
  if (s.host === "codex") return codexQueue(sid, text);
  if (s.host === "openclaw" && s.openclaw) return openclawWake(s.openclaw, text);
  if (s.inbox?.socket && (await postToInbox(s.inbox.socket, s.inbox.token, text))) return { state: "received" };
  return { state: "failed", reason: "the session's inbox did not take the wake" };
}

module.exports = {
  claudeAgents, claudeAgentsAsync, claudeRespawn, codexThreads, nativeName, isHelperSource, codexJoinsByItself, autoJoin, claimSpawn, adoptByName,
  WAKE_PREFIX, WAKE_TEXT, postToInbox, socketAlive, codexQueue, wake, bindingsOf, openclawSessionId, findOpenclaw,
};
