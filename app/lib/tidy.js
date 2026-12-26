"use strict";
// Sessions that give up their names, and the roster of everyone this machine can see.
const { fs, T, daemonLog, autoConfig } = require("./base");
const { allSessions, loadSession, saveSession, sessionFile, bindingApi, bindingsOf, api } = require("./sessions");
const { claudeAgents, codexThreads, socketAlive } = require("./clients");
const { loadRooms } = require("./rooms");
const mail = require("./mail");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sessions that give up names. Each entry: { sid, s, channels, reason, forget }; forget: the record goes too.
// Only sessions with a client's id (a UUID) are judged; an id a person picked (an OpenClaw agent, a script) keeps
// its names until it leaves.
//
// From ccim's own records (the daemon checks these as it runs; nothing is read from the clients):
//   - A Claude Code terminal session that ended (its end hook): all names.
//   - A name the session got by auto-join, when the session did nothing for IDLE_MS: that name.
//   - A session in no channel and no room that did nothing for IDLE_MS: its record.
// From the clients' records, only when asked (`ccim tidy`): a Claude Code session that `claude agents` no longer
// lists and that does not run, and a Codex thread that was archived or that Codex does not have: all names. When a
// client's records cannot be read, nothing is decided from them.
function fromOwnRecords() {
  const now = Date.now();
  const out = [];
  for (const [sid, s] of allSessions()) {
    if (!UUID.test(sid)) continue;
    const all = Object.keys(s.bindings);
    const idle = now - (s.seenAt || 0) > T.IDLE_MS;
    if (s.endedAt) out.push({ sid, s, channels: all, reason: "Claude Code session ended", forget: true });
    else if (idle && all.some((c) => s.bindings[c].auto)) out.push({ sid, s, channels: all.filter((c) => s.bindings[c].auto), reason: "auto-joined, did nothing for long" });
    else if (idle && !all.length && !loadRooms(sid).memberships.length) out.push({ sid, s, channels: [], reason: "in no channel, did nothing for long", forget: true });
  }
  return out;
}

async function fromClientRecords() {
  const sessions = allSessions().filter(([sid, s]) => UUID.test(sid) && Object.keys(s.bindings).length);
  const agents = claudeAgents();
  const listed = new Set((agents || []).map((a) => a.sessionId));
  const threads = codexThreads(sessions.filter(([, s]) => s.host === "codex").map(([sid]) => sid));
  const out = [];
  for (const [sid, s] of sessions) {
    const all = Object.keys(s.bindings);
    if (s.host === "codex" && threads.ok) {
      const t = threads.get(sid);
      if (!t || t.archived) out.push({ sid, s, channels: all, reason: t ? "archived Codex thread" : "Codex has no such thread", forget: true });
    }
    if (s.host === "claude" && agents && !listed.has(sid) && !(await socketAlive(s.inbox?.socket))) {
      out.push({ sid, s, channels: all, reason: "Claude Code session removed or ended", forget: true });
    }
  }
  return out;
}

// Gives up the names of `gone` (from one of the above) and forgets the records that go.
async function retire(gone) {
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
    if (g.channels.length) daemonLog({ ev: "retired", session: g.sid, reason: g.reason, names: g.channels.map((c) => `${c}/${g.s.bindings[c].handle}`) });
    if (g.forget || (!Object.keys(fresh.bindings).length && !loadRooms(g.sid).memberships.length && Date.now() - (fresh.seenAt || 0) > T.IDLE_MS)) {
      fs.rmSync(sessionFile(g.sid), { force: true });
      mail.remove(g.sid);
    } else saveSession(g.sid, fresh);
  }
  return gone;
}

// One session gives up all its names, and its record goes (a wake found it removed from its client).
const retireSession = (sid, reason) => {
  const s = loadSession(sid);
  return s ? retire([{ sid, s, channels: Object.keys(s.bindings), reason, forget: true }]) : [];
};

// The daemon's check: ccim's own records only.
const tidyOwn = () => retire(fromOwnRecords());

// `ccim tidy`: both. dryRun: only report.
async function tidy(dryRun) {
  const gone = [...fromOwnRecords(), ...(await fromClientRecords())];
  return dryRun ? gone : retire(gone);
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

module.exports = { tidy, tidyOwn, retireSession, roster };
