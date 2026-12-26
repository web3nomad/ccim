"use strict";
// Claude Code and Codex hooks. They are told their client (`--client`), read the session id from stdin, and never get
// in the user's way: any failure exits 0 silently. They stay local and quick; the network is the daemon's job.
//   start   record the session (every session, in a channel or not), join the auto-join channel if one is set,
//           make sure the daemon runs
//   prompt  the one place messages are handed to a session: attach what waits in its mail folder to this turn, or
//           stop a wake turn that has nothing left to hand over. A turn a person started is marked for the relay.
//           Messages an interrupted turn had are attached again.
//   stop    the turn ended: what it was handed is read now. Marks that a turn ended (the daemon then fetches what
//           focus mode held back)
//   end     a Claude Code session ended. A terminal session is gone (the daemon gives up its names); a background one
//           only stopped and can be restarted.
const { VERSION, readJson, newer, HOME, path } = require("./base");
const { setSelf, loadSession, saveSession, newSession, touch, bindingsOf } = require("./sessions");
const { adoptByName, autoJoin, describe } = require("./clients");
const { loadRooms } = require("./rooms");
const { ensureDaemon, unreachable } = require("./daemon");
const { formatItems, startLine } = require("./format");
const mail = require("./mail");

// A turn the daemon started: its notice, possibly wrapped by the client ("Another Claude session sent a message: …").
const isWake = (prompt) => /\[ccim\] (new message|you were called)/.test(String(prompt || "").slice(0, 400));

const out = (o) => process.stdout.write(JSON.stringify(o));

// When each client's hooks last ran, for `ccim doctor`: Codex runs a plugin's hooks only once a person approved them.
function noteHook(client) {
  const file = path.join(HOME, "hooks-seen.json");
  const seen = readJson(file, {});
  if (Date.now() - (seen[client] || 0) < 60000) return;
  try { require("./base").writeJson(file, { ...seen, [client]: Date.now() }); } catch {}
}

async function hook(args) {
  const [event] = args;
  const client = args[args.indexOf("--client") + 1];
  const input = readJson(0, {});
  const sid = input.session_id;
  if (!sid || !["claude", "codex"].includes(client)) return;
  const me = setSelf({ id: sid, host: client });
  noteHook(client);
  let s = loadSession(sid);

  if (event === "start") {
    require("./install").setupIfNeeded();
    if (client === "claude") s = await adoptByName(sid, s);
    s ||= newSession(client);
    const own = describe(client, sid);
    s.cwd = input.cwd || s.cwd;
    s.name = own.name || s.name;
    s.kind = own.kind || s.kind;
    delete s.endedAt;
    touch(me, s);
    await autoJoin(sid, s).catch(() => {});
    saveSession(sid, s);
    if (!Object.keys(s.bindings).length && !loadRooms(sid).memberships.length) return;
    ensureDaemon();
    if (client === "codex") return;
    const where = bindingsOf(s).map((b) => `channel "${b.channel}" as "${b.handle}"`).join(" and ");
    const latest = readJson(path.join(HOME, "latest.json"), null)?.version;
    if (where) console.log(startLine({ where, latest: latest && newer(latest, VERSION) ? latest : null, running: VERSION, unreachable: unreachable() }));
    return;
  }

  s ||= touch(me, newSession(client));
  if (event === "end") {
    // A Codex thread outlives its session end and is still woken. A Claude Code session is not reachable now; a
    // terminal one is gone for good (the daemon gives up its names), a background one can be restarted.
    if (client === "claude") {
      s.inbox = null;
      if (s.kind !== "background") s.endedAt = Date.now();
      saveSession(sid, s);
    }
    return;
  }
  saveSession(sid, touch(me, s));
  if (Object.keys(s.bindings).length || loadRooms(sid).memberships.length) ensureDaemon();

  if (event === "stop") {
    mail.finish(sid);
    return mail.mark(sid, "turn");
  }
  if (event !== "prompt") return;

  const wakeTurn = isWake(input.prompt);
  if (!wakeTurn) mail.mark(sid, "human");
  // Still in hand/: the turn they were attached to never ended (it was interrupted).
  const taken = [...mail.handing(sid), ...mail.hand(sid, mail.pending(sid))];
  if (taken.length) {
    return out({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: formatItems(taken, { host: client }) } });
  }
  // Nothing left: whatever this wake was for was handed over in an earlier turn.
  if (wakeTurn) out({ decision: "block", reason: "[ccim] nothing new: the messages were already handed over in an earlier turn." });
}

module.exports = { hook, isWake };
