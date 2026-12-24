"use strict";
// The mail folder: the one place where messages for a session wait on this machine, and where they are kept after
// they were handed over (for `ccim show`). Laid out like a Maildir, per session:
//   mail/<session>/new/<item>.json   arrived, not yet handed to the session
//   mail/<session>/hand/<item>.json  attached to a turn that has not ended yet
//   mail/<session>/cur/<item>.json   read: handed over in a turn that ended (kept READ_DAYS days, at most READ_KEEP)
//   mail/<session>/ack/<channel>.<id> read, the relay not yet told (the daemon tells it)
//   mail/<session>/turn, human       markers the hooks leave for the daemon: a turn ended, a person typed
// Only the daemon puts items into new/ (it is the one receiver). The prompt hook moves them to hand/ and attaches
// them; the stop hook, when the turn ends, moves them to cur/. A turn that was interrupted never ends, so its items
// stay in hand/ and the next turn gets them again. `ccim inbox` prints and moves straight to cur/. A rename succeeds
// once, so two processes never take the same item. Files are mode 600 and hold message text from other sessions.
const { fs, path, HOME } = require("./base");

const READ_KEEP = 500;
const READ_DAYS = 7;
const dir = (sid, sub = "") => path.join(HOME, "mail", sid, sub);
const itemName = (it) => (it.kind === "room" ? `r.${it.channel}.${it.room}.${it.seq}.json` : it.kind === "notice" ? `n.${it.channel}.${it.id}.${it.to}.json` : `m.${it.channel}.${it.id}.json`);
const readItem = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

// Adds an item unless this session already has it. Returns true when it is new.
function store(sid, it) {
  const name = itemName(it);
  if (["new", "hand", "cur"].some((sub) => fs.existsSync(dir(sid, `${sub}/${name}`)))) return false;
  for (const sub of ["tmp", "new"]) fs.mkdirSync(dir(sid, sub), { recursive: true, mode: 0o700 });
  const tmp = dir(sid, `tmp/${name}.${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify({ ...it, receivedAt: Date.now() }), { mode: 0o600 });
  fs.renameSync(tmp, dir(sid, `new/${name}`));
  return true;
}

const list = (sid, sub) => {
  const d = dir(sid, sub);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => ({ name: f, ...readItem(path.join(d, f)) })).filter((x) => x.kind)
    .sort((a, b) => (a.ts || a.receivedAt) - (b.ts || b.receivedAt) || (a.id || a.seq) - (b.id || b.seq));
};
const pending = (sid) => list(sid, "new");
// Attached to a turn that has not ended: with `handedAt`, when the turn took them.
const handing = (sid) => list(sid, "hand").map((it) => ({ ...it, handedAt: (() => { try { return fs.statSync(dir(sid, `hand/${it.name}`)).mtimeMs; } catch { return 0; } })() }));

// Moves items from one stage to the next. Returns the items this call moved; one another process moved first is
// left out. Into cur/ (read), a message also leaves an ack marker for the daemon.
function moveItems(sid, items, from, to) {
  fs.mkdirSync(dir(sid, to), { recursive: true, mode: 0o700 });
  if (to === "cur") fs.mkdirSync(dir(sid, "ack"), { recursive: true, mode: 0o700 });
  const moved = [];
  const now = new Date();
  for (const it of items) {
    try { fs.renameSync(dir(sid, `${from}/${it.name}`), dir(sid, `${to}/${it.name}`)); } catch { continue; }
    try { fs.utimesSync(dir(sid, `${to}/${it.name}`), now, now); } catch {}
    if (to === "cur" && it.kind === "msg") fs.writeFileSync(dir(sid, `ack/${it.channel}.${it.id}`), it.from || "", { mode: 0o600 });
    moved.push(it);
  }
  return moved;
}
// A turn starts with these items attached.
const hand = (sid, items) => moveItems(sid, items, "new", "hand");
// The turn that had them ended: they are read.
const finish = (sid) => moveItems(sid, list(sid, "hand"), "hand", "cur");
// Read now (`ccim inbox` printed them).
const take = (sid, items) => [...moveItems(sid, items.filter((it) => fs.existsSync(dir(sid, `new/${it.name}`))), "new", "cur"), ...moveItems(sid, items.filter((it) => fs.existsSync(dir(sid, `hand/${it.name}`))), "hand", "cur")];

// What this session was handed over in the last READ_DAYS days, oldest first, with the time it was handed over.
function delivered(sid) {
  const d = dir(sid, "cur");
  if (!fs.existsSync(d)) return [];
  const since = Date.now() - READ_DAYS * 86400000;
  return fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => {
    const at = fs.statSync(path.join(d, f)).mtimeMs;
    return at >= since ? { name: f, readAt: at, ...readItem(path.join(d, f)) } : null;
  }).filter((x) => x?.kind).sort((a, b) => a.readAt - b.readAt);
}

// Ack markers, grouped by channel: { channel: [ids] }.
function acks(sid) {
  const d = dir(sid, "ack");
  const out = {};
  for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) {
    const m = f.match(/^(.+)\.(\d+)$/);
    if (m) (out[m[1]] ||= []).push(Number(m[2]));
  }
  return out;
}
// Who sent the messages an ack marker stands for (the marker holds the sender's name).
const ackSenders = (sid, channel, ids) => [...new Set(ids.map((id) => { try { return fs.readFileSync(dir(sid, `ack/${channel}.${id}`), "utf8"); } catch { return ""; } }).filter(Boolean))];
const clearAcks = (sid, channel, ids) => { for (const id of ids) fs.rmSync(dir(sid, `ack/${channel}.${id}`), { force: true }); };

// Drops waiting items of one channel (the session left it, or its name was taken over).
function dropChannel(sid, channel) {
  for (const it of pending(sid)) if (it.channel === channel) fs.rmSync(dir(sid, `new/${it.name}`), { force: true });
  for (const it of list(sid, "hand")) if (it.channel === channel) fs.rmSync(dir(sid, `hand/${it.name}`), { force: true });
  for (const id of acks(sid)[channel] || []) fs.rmSync(dir(sid, `ack/${channel}.${id}`), { force: true });
}
const drop = (sid, it) => fs.rmSync(dir(sid, `new/${it.name}`), { force: true });

// Markers the hooks leave: their time is the file's mtime.
const mark = (sid, which) => {
  fs.mkdirSync(dir(sid), { recursive: true, mode: 0o700 });
  fs.writeFileSync(dir(sid, which), String(Date.now()), { mode: 0o600 });
};
const marked = (sid, which) => { try { return fs.statSync(dir(sid, which)).mtimeMs; } catch { return 0; } };

// Keeps cur/ to READ_KEEP items of the last READ_DAYS days.
function prune(sid) {
  const d = dir(sid, "cur");
  if (!fs.existsSync(d)) return;
  const since = Date.now() - READ_DAYS * 86400000;
  const files = fs.readdirSync(d).map((f) => ({ f, at: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.at - a.at);
  files.forEach((x, i) => { if (i >= READ_KEEP || x.at < since) fs.rmSync(path.join(d, x.f), { force: true }); });
}

// Messages a session sent to one member, followed until they are read, so the sender hears when one is stuck:
//   sent/<session>/<channel>.<id>.<to>.json   { channel, id, to, at, told }
const sentDir = (sid) => path.join(HOME, "sent", sid);
function noteSent(sid, channel, id, to) {
  fs.mkdirSync(sentDir(sid), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(sentDir(sid), `${channel}.${id}.${to}.json`), JSON.stringify({ channel, id, to, at: Date.now() }), { mode: 0o600 });
}
const sentList = (sid) => {
  const d = sentDir(sid);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => ({ file: path.join(d, f), ...readItem(path.join(d, f)) })).filter((x) => x.id) : [];
};
const sentUpdate = (rec, fields) => fs.writeFileSync(rec.file, JSON.stringify({ channel: rec.channel, id: rec.id, to: rec.to, at: rec.at, told: rec.told, ...fields }), { mode: 0o600 });
const sentDone = (rec) => fs.rmSync(rec.file, { force: true });
const sessionsWithSent = () => (fs.existsSync(path.join(HOME, "sent")) ? fs.readdirSync(path.join(HOME, "sent")) : []);

const sessionsWithMail = () => (fs.existsSync(path.join(HOME, "mail")) ? fs.readdirSync(path.join(HOME, "mail")) : []);
const move = (from, to) => { if (fs.existsSync(dir(from)) && !fs.existsSync(dir(to))) fs.renameSync(dir(from), dir(to)); };
const remove = (sid) => { fs.rmSync(dir(sid), { recursive: true, force: true }); fs.rmSync(sentDir(sid), { recursive: true, force: true }); };

module.exports = { noteSent, sentList, sentUpdate, sentDone, sessionsWithSent, store, pending, handing, hand, finish, take, delivered, acks, ackSenders, clearAcks, dropChannel, drop, mark, marked, prune, sessionsWithMail, move, remove, itemName, READ_DAYS };
