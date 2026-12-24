"use strict";
// Claude Code and Codex hooks. They are told their client (`--client`), read the session id from stdin, and never get
// in the user's way: any failure exits 0 silently. They stay local and quick; the network is the daemon's job.
//   start   record the session, join the auto-join channel, make sure the daemon runs
//   prompt  the one place messages are handed to a session: attach what waits in its mail folder to this turn, or
//           stop a wake turn that has nothing left to hand over. A turn a person started is marked for the relay.
//           Messages an interrupted turn had are attached again.
//   stop    the turn ended: what it was handed is read now. Marks that a turn ended (the daemon then fetches what
//           focus mode held back)
//   end     a Claude Code session that ends is no longer reachable
const { fs, VERSION, readJson, autoConfig, newer, HOME, path } = require("./base");
const { setSelf, loadSession, saveSession, newSession, sessionFile, touch, bindingsOf } = require("./sessions");
const { claimSpawn, adoptByName, autoJoin, nativeName } = require("./clients");
const { loadRooms } = require("./rooms");
const { ensureDaemon } = require("./daemon");
const { formatItems } = require("./format");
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
    if (client === "codex") s ||= claimSpawn(sid);
    if (client === "claude") s = await adoptByName(sid, s);
    const rooms = loadRooms(sid).memberships.length;
    // A session ccim knows nothing about gets a file only when it joins something.
    if (!s && !rooms && !autoConfig()) return;
    s ||= newSession(client);
    s.cwd = input.cwd || s.cwd;
    s.name = nativeName(client, sid) || s.name;
    touch(me, s);
    // A Codex thread is only saved, and a person's first prompt only known, once it runs: it joins from a later hook.
    if (client === "claude") await autoJoin(sid, s).catch(() => {});
    if (!Object.keys(s.bindings).length && !rooms && !s.autoOff) return void fs.rmSync(sessionFile(sid), { force: true });
    saveSession(sid, s);
    ensureDaemon();
    if (client === "codex") return;
    const where = bindingsOf(s).map((b) => `channel "${b.channel}" as "${b.handle}"`).join(" and ");
    const latest = readJson(path.join(HOME, "latest.json"), null);
    const update = latest?.version && newer(latest.version, VERSION) ? ` ccim ${latest.version} is available (this machine runs ${VERSION}); tell your user, who can run \`ccim update\`.` : "";
    if (where) console.log(`ccim: this session is joined to ${where}. New messages are attached to its turns as they arrive.${update}`);
    return;
  }

  // A Codex thread joins the auto-join channel once a person has typed in it (see codexJoinsByItself).
  const auto = autoConfig();
  if (client === "codex" && (event === "prompt" || event === "stop") && auto && !s?.autoOff && !s?.bindings?.[auto.channel]) {
    const fresh = s || newSession(client);
    fresh.cwd = input.cwd || fresh.cwd;
    fresh.name = nativeName(client, sid) || fresh.name;
    await autoJoin(sid, touch(me, fresh)).catch(() => {});
    if (Object.keys(fresh.bindings).length) s = fresh;
  }
  if (!s && !loadRooms(sid).memberships.length) return;
  s ||= newSession(client);

  if (event === "end") {
    // A Codex thread outlives its session end and is still woken; a Claude Code session is not.
    if (client === "claude") { s.inbox = null; saveSession(sid, s); }
    return;
  }
  saveSession(sid, touch(me, s));
  ensureDaemon();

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
