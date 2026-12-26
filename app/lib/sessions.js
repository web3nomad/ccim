"use strict";
// Which session a command belongs to, what this machine keeps about each session, and the relay API.
const { fs, path, HOME, spawnSync, readJson, writeJson, die, relayIn, relayField } = { ...require("./base"), spawnSync: require("child_process").spawnSync };

// ---- Which session is this ---------------------------------------------------------------------------------------
// Hooks are told their client (`--client claude|codex` in each plugin's hook file) and get the session id on stdin.
// A command an agent runs finds its session in the environment: Claude Code sets CLAUDE_CODE_SESSION_ID and Codex
// sets CODEX_THREAD_ID for the commands they run. Children inherit both, so a Codex started from a Claude Code shell
// sees the Claude id too; only then does the nearest Claude Code or Codex among this process's ancestors decide.
// CCIM_SESSION / CCIM_HOST override everything (tests, plain CLIs such as OpenClaw).

function nearestClient() {
  let text;
  if (process.env.CCIM_FAKE_PS !== undefined) text = fs.readFileSync(process.env.CCIM_FAKE_PS, "utf8");
  else {
    const r = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 3000 });
    // Codex's sandbox does not allow listing processes.
    if (r.status !== 0) return process.env.CODEX_SANDBOX ? "codex" : null;
    text = r.stdout;
  }
  const procs = new Map();
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  const start = process.env.CCIM_FAKE_PID ? Number(process.env.CCIM_FAKE_PID) : process.ppid;
  for (let pid = start, n = 0; pid > 1 && n < 64; n++) {
    const p = procs.get(pid);
    if (!p) break;
    const base = path.basename(p.comm);
    if (base === "claude") return "claude";
    if (/^codex/i.test(base) || /\/Codex[^/]*\.app\//.test(p.comm)) return "codex";
    pid = p.ppid;
  }
  return null;
}

let selfCache;
function self() {
  if (selfCache) return selfCache;
  const env = process.env;
  if (env.CCIM_SESSION) {
    const host = env.CCIM_HOST || loadSession(env.CCIM_SESSION)?.host || (env.CODEX_THREAD_ID && !env.CLAUDE_CODE_SESSION_ID ? "codex" : "claude");
    return (selfCache = { id: env.CCIM_SESSION, host });
  }
  const both = env.CODEX_THREAD_ID && env.CLAUDE_CODE_SESSION_ID;
  const host = env.CCIM_HOST || (both ? nearestClient() || "codex" : env.CODEX_THREAD_ID ? "codex" : env.CLAUDE_CODE_SESSION_ID ? "claude" : null);
  const id = host === "codex" ? env.CODEX_THREAD_ID : host === "claude" ? env.CLAUDE_CODE_SESSION_ID : undefined;
  return (selfCache = { id: id || undefined, host: host || "plain" });
}
const setSelf = (me) => (selfCache = me);

// ---- Session state -----------------------------------------------------------------------------------------------
// sessions/<id>.json, one per agent session this machine has seen (its start hook writes it, whether or not it is in
// a channel):
//   { v: 3, host, kind, name, cwd, inbox: { socket, token } | null, openclaw: { bin, agent, key } (an OpenClaw
//     session), seenAt, endedAt, autoOff, bindings: { <channel>: { relay, handle, token, auto } } }
// endedAt: a Claude Code terminal session ended (its end hook); the daemon then gives up its names.
// kind: what the client says the session is; for Claude Code "background" (listed by `claude agents`, restartable)
// or "terminal". name: the session's own name in its client, if it has one.

const sessionFile = (sid) => path.join(HOME, "sessions", `${sid}.json`);

function loadSession(sid) {
  if (!sid) return null;
  const raw = readJson(sessionFile(sid), null);
  if (!raw) return null;
  return { host: raw.host, kind: raw.kind, name: raw.name, cwd: raw.cwd, inbox: raw.inbox || null, openclaw: raw.openclaw || undefined, seenAt: raw.seenAt || 0, endedAt: raw.endedAt || undefined, autoOff: !!raw.autoOff, bindings: Object.fromEntries(Object.entries(raw.bindings || {}).map(([c, b]) => [c, { ...b, relay: relayIn(b) }])) };
}

function saveSession(sid, s) {
  writeJson(sessionFile(sid), { v: 3, host: s.host, kind: s.kind || undefined, name: s.name, cwd: s.cwd, inbox: s.inbox || null, openclaw: s.openclaw || undefined, seenAt: s.seenAt || 0, endedAt: s.endedAt || undefined, autoOff: s.autoOff || undefined, bindings: Object.fromEntries(Object.entries(s.bindings).map(([c, b]) => [c, { ...b, relay: relayField(b.relay) }])) });
}

const newSession = (host) => ({ host, inbox: null, seenAt: 0, autoOff: false, bindings: {} });

function allSessions() {
  const dir = path.join(HOME, "sessions");
  const out = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".json")) continue;
    const sid = f.slice(0, -5);
    const s = loadSession(sid);
    if (s) out.push([sid, s]);
  }
  return out;
}

const bindingApi = (b, channel) => ({ relay: b.relay, channel, handle: b.handle, token: b.token });
const bindingsOf = (s) => Object.entries(s?.bindings || {}).map(([channel, b]) => bindingApi(b, channel));

function dropBinding(sid, channel, token) {
  const s = loadSession(sid);
  if (s?.bindings[channel]?.token !== token) return;
  delete s.bindings[channel];
  saveSession(sid, s);
}

// Records what the daemon needs to reach this session: its client, when it was last active, and for Claude Code
// the inbox socket that hooks and commands see in their environment.
function touch(me, s) {
  s.host ||= me.host;
  s.seenAt = Date.now();
  if (me.host === "claude" && process.env.CLAUDE_CODE_MESSAGING_SOCKET) {
    s.inbox = { socket: process.env.CLAUDE_CODE_MESSAGING_SOCKET, token: process.env.CLAUDE_CODE_MESSAGING_TOKEN || "" };
  }
  return s;
}

function needSelf() {
  const me = self();
  if (!me.id) die("no session id; run this from inside Claude Code or Codex (or set CCIM_SESSION)");
  return me;
}

function needBindings() {
  const me = needSelf();
  const s = loadSession(me.id);
  if (!s || !Object.keys(s.bindings).length) die("this session has not joined a channel. Run: ccim join <channel>/<handle>");
  return { me, s };
}

// The binding a command means: the only one, or the one named with --channel.
function pickBinding(s, channel, verb) {
  const list = bindingsOf(s);
  if (channel) return list.find((b) => b.channel === channel) || die(`this session is not in channel "${channel}". Channels: ${list.map((b) => b.channel).join(", ")}`);
  if (list.length === 1) return list[0];
  die(`this session is in several channels (${list.map((b) => b.channel).join(", ")}); add --channel <name> to ${verb}`);
}

// ---- The relay ---------------------------------------------------------------------------------------------------
async function api(s, method, op, body, timeout = 10000) {
  const res = await fetch(`${s.relay}/c/${s.channel}/${op}`, {
    method,
    headers: { "content-type": "application/json", ...(s.token && { authorization: `Bearer ${s.token}` }), ...(s.secret && { "x-ccim-secret": s.secret }), ...(s.key && { "x-ccim-key": s.key }), ...(s.invite && { "x-ccim-invite": s.invite }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

module.exports = {
  nearestClient, self, setSelf, sessionFile, loadSession, saveSession, newSession, allSessions,
  bindingApi, bindingsOf, dropBinding, touch, needSelf, needBindings, pickBinding, api,
};
