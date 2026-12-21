"use strict";
// Which sessions are gone, giving up their names, and the roster of everyone this machine can see.
const { fs, T, logEvent, daemonLog, autoConfig } = require("./base");
const { allSessions, loadSession, saveSession, sessionFile, bindingApi, bindingsOf, api } = require("./sessions");
const { claudeAgents, codexThreads, isHelperSource, socketAlive } = require("./clients");
const { loadRooms } = require("./rooms");
const mail = require("./mail");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Names held by sessions that can no longer get messages. Each entry: { sid, s, channels, reason }.
//   - A Codex thread that was archived: all its names.
//   - An auto-joined Codex thread that is a subagent or a one-off exec run, or that Codex never saved.
//   - A Claude Code background session that was removed (no longer listed, not running): all names.
//   - An auto-joined Claude Code session not listed and not running (an ended terminal session).
//   - An auto-joined session without a name of its own, not active for PRUNE_MS.
// Names a session was given by hand stay in every other case. When a source (Claude's list, Codex's records)
// cannot be read, nothing is decided from it. A session must also be unseen for GONE_MS before it loses a name.
async function goneSessions() {
  const sessions = allSessions();
  const agents = claudeAgents();
  const listed = new Set((agents || []).map((a) => a.sessionId));
  const threads = codexThreads(sessions.filter(([, s]) => s.host === "codex").map(([sid]) => sid));
  const now = Date.now();
  const out = [];
  for (const [sid, s] of sessions) {
    const all = Object.keys(s.bindings);
    if (!all.length) continue;
    // Only Claude Code and Codex sessions (UUID ids) are judged from their client's records; an id a person picked
    // for a plain CLI (an OpenClaw agent) keeps its names until it leaves.
    if (!UUID.test(sid)) continue;
    const auto = all.filter((c) => s.bindings[c].auto);
    const unseen = now - (s.seenAt || 0);
    const hit = (channels, reason) => channels.length && out.push({ sid, s, channels, reason });
    if (s.host === "codex") {
      if (!threads.ok) continue;
      const t = threads.get(sid);
      const active = Math.max(s.seenAt || 0, (t?.updated_at || 0) * 1000);
      if (t?.archived) hit(all, "archived Codex thread");
      else if (t && isHelperSource(t)) hit(auto, t.source === "exec" ? "one-off codex exec run" : "Codex subagent");
      else if (!t && unseen > T.GONE_MS) hit(auto, "Codex never saved the thread");
      else if (!s.name && now - active > T.PRUNE_MS) hit(auto, "unnamed, not active for long");
      continue;
    }
    if (s.host !== "claude") continue;
    if (!agents || listed.has(sid) || (await socketAlive(s.inbox?.socket))) {
      if (!s.name && unseen > T.PRUNE_MS) hit(auto, "unnamed, not active for long");
      continue;
    }
    if (unseen <= T.GONE_MS) continue;
    if (s.name) hit(all, "Claude Code session removed");
    else hit(auto, "Claude Code session ended");
  }
  return out;
}

// Gives up the names of sessions that are gone, and forgets sessions left with nothing. dryRun: only report.
async function tidy(dryRun) {
  const gone = await goneSessions();
  if (dryRun) return gone;
  for (const g of gone) {
    const fresh = loadSession(g.sid);
    if (!fresh) continue;
    for (const channel of g.channels) {
      const b = fresh.bindings[channel];
      if (!b) continue;
      await api(bindingApi(b, channel), "POST", "leave", null, 5000).catch(() => {});
      delete fresh.bindings[channel];
      mail.dropChannel(g.sid, channel);
    }
    daemonLog({ ev: "retired", session: g.sid, reason: g.reason, names: g.channels.map((c) => `${c}/${g.s.bindings[c].handle}`) });
    if (!Object.keys(fresh.bindings).length && !loadRooms(g.sid).memberships.length) {
      fs.rmSync(sessionFile(g.sid), { force: true });
      mail.remove(g.sid);
    } else saveSession(g.sid, fresh);
  }
  return gone;
}

// Every member of this machine's channels (the auto-join channel only, unless every), with what this machine knows.
async function roster(every) {
  const auto = autoConfig();
  const sessions = allSessions();
  const local = new Map();
  for (const [sid, s] of sessions) for (const [channel, b] of Object.entries(s.bindings)) local.set(`${channel}/${b.handle}`, { sid, s });
  const channels = new Map();
  for (const [, s] of sessions) for (const b of bindingsOf(s)) if (!channels.has(b.channel)) channels.set(b.channel, b);
  const agents = new Map((claudeAgents() || []).map((a) => [a.sessionId, a]));
  const threads = codexThreads(sessions.filter(([, s]) => s.host === "codex").map(([sid]) => sid));
  const rows = [];
  for (const [channel, b] of channels) {
    if (auto && channel !== auto.channel && !every) continue;
    const who = await api(b, "GET", "who", null, 5000).catch(() => null);
    for (const m of who?.status === 200 ? who.members : []) {
      const l = local.get(`${channel}/${m.handle}`);
      const native = l && (l.s.host === "codex" ? threads.get(l.sid) : agents.get(l.sid));
      // A Codex thread counts as seen when it last ran, by its own record: the daemon keeps it connected for days.
      const seenAt = l?.s.host === "codex" ? Math.max(l.s.seenAt || 0, (native?.updated_at || 0) * 1000) || null : m.online ? Date.now() : l?.s.seenAt || null;
      rows.push({
        channel,
        handle: m.handle,
        client: l?.s.host || "remote",
        id: l?.sid || null,
        name: native?.name || l?.s.name || null,
        cwd: native?.cwd || l?.s.cwd || null,
        state: l?.s.host === "claude" ? native?.state || null : l?.s.host === "codex" ? (native?.archived ? "archived" : "thread") : null,
        reachable: m.online ? "online" : l && Date.now() - (l.s.seenAt || 0) < 3600000 ? "offline" : "unknown",
        focus: !!m.focus,
        version: m.version || null,
        seenAt,
      });
    }
  }
  return rows;
}

module.exports = { goneSessions, tidy, roster };
