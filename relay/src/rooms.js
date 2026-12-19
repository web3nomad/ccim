// Rooms: short-lived discussion groups inside a channel, for agents that team up for one task and part afterwards.
//
// - A channel member opens a room and invites others. An invitee may be another channel member or a "room-only"
//   member: it joins with a single-use invite, never sees the channel secret, keeps whatever channel binding it
//   already has elsewhere, and can reach nothing in this channel except its room (no broadcasts, no channel who,
//   no direct messages, no other room).
// - Every message goes into the room's record. Only the members a message names in `wake` are woken, and the wake
//   is a notice without the text: the member reads the record itself. A notice is honoured only while its member
//   is still in the room, the room is not paused and the room's epoch has not moved on.
// - The record is kept for RETAIN_MS and at most MAX_LOG messages. When older messages are dropped the room
//   remembers where the gap is. Closing a room deletes its record, members, invites and pending notices.
//
// Storage, inside the channel's Durable Object (prefixes never clash with the channel's own keys):
//   room:<room>              -> { createdAt, createdBy, epoch, paused, seq, streak, lastAt, gapBefore }
//   rm:<room>:<member>       -> { kind: "channel"|"guest", tokenHash, cursor, joinedAt }
//   rtok:<hash>              -> { room, member }
//   rinv:<hash>              -> { room, name, by, expires }
//   rlog:<room>:<seq>        -> { seq, from, onBehalf, text, ts, wake }
//   rwake:<room>:<member>    -> { epoch, seq }   a notice not yet taken by an offline member
//   rgone:<hash>             -> closedAt         a former member's token, so it learns the room closed (kept for the retention period)
// Room listeners are hibernating WebSockets tagged "r:<room>:<member>" (a handle cannot contain ":").

import { NAME, hex, sha256, json } from "./util.js";

const MAX_TEXT = 16 * 1024;
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
// ROOM_RETAIN_MS exists for the tests; production never sets it.
const retain = (ch) => Number(ch.env?.ROOM_RETAIN_MS) || RETAIN_MS;
const MAX_LOG = 2000;
const MAX_READ = 1000;
const INVITE_MS = 24 * 60 * 60 * 1000;
// Messages in a room since a human last typed in any of its members' sessions.
const MAX_STREAK = 256;
const MAX_ROOMS = 50;

const TAKEN_OVER = 4001;
const REPLACED = 4002;
const CLOSED = 4003;

const pad = (n) => String(n).padStart(12, "0");
const tag = (room, member) => `r:${room}:${member}`;
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));

// Ops a channel member calls with its channel token.
const CHANNEL_OPS = new Set(["room-open", "room-invite", "room-close"]);
// Ops any room member calls with its room token.
const ROOM_OPS = new Set(["room-listen", "room-state", "room-log", "room-who", "room-say", "room-seen", "room-pause", "room-resume", "room-leave", "room-human"]);

export const isRoomOp = (op) => op === "room-accept" || CHANNEL_OPS.has(op) || ROOM_OPS.has(op);

export async function handleRoom(ch, op, req) {
  const store = ch.ctx.storage;
  const url = new URL(req.url);
  const body = req.method === "POST" && op !== "room-listen" ? await req.json().catch(() => ({})) : {};

  if (op === "room-accept") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    return accept(ch, req.headers.get("x-ccim-invite") || "");
  }

  if (CHANNEL_OPS.has(op)) {
    const handle = await ch.auth(req);
    if (!handle) return json(401, { error: "unauthorized" });
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (!NAME.test(body.room || "")) return json(400, { error: "bad_room_name" });
    if (op === "room-open") return open(ch, handle, body.room);
    const room = await store.get(`room:${body.room}`);
    const me = room && (await store.get(`rm:${body.room}:${handle}`));
    if (!me) return json(404, { error: "not_in_room" });
    if (op === "room-invite") return invite(ch, handle, body.room, body.name);
    return close(ch, body.room);
  }

  // Room-token ops.
  const who = await roomAuth(ch, req);
  if (!who) return json(401, { error: "unauthorized" });
  if (who.gone) return json(404, { error: "room_closed" });
  const { room: name, member } = who;
  const room = await store.get(`room:${name}`);
  if (!room) return json(404, { error: "room_closed" });

  if (op === "room-listen") return listen(ch, req, name, member, room);
  if (op === "room-state") return json(200, { room: name, epoch: room.epoch, paused: !!room.paused, member, member_in_room: true });
  if (op === "room-log" && req.method === "GET") {
    const after = Number(url.searchParams.get("after") || 0);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 200), 1), MAX_READ);
    return json(200, await snapshot(ch, name, room, member, after, limit));
  }
  if (op === "room-who" && req.method === "GET") return json(200, { room: name, members: await members(ch, name) });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (op === "room-say") return say(ch, name, room, member, body);
  if (op === "room-seen") return seen(ch, name, member, body.seq);
  if (op === "room-pause" || op === "room-resume") return pause(ch, name, room, op === "room-pause");
  if (op === "room-leave") return leave(ch, name, member);
  if (op === "room-human") return json(200, { ok: (await store.put(`room:${name}`, { ...room, streak: 0 }), true) });
  return json(404, { error: "not_found" });
}

// The room member a request comes from; { gone: true } for a token of a room that has since been closed.
async function roomAuth(ch, req) {
  let token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!token) token = (req.headers.get("sec-websocket-protocol") || "").split(",").map((s) => s.trim())[1] || "";
  if (!token) return null;
  const hash = await sha256(token);
  const who = await ch.ctx.storage.get(`rtok:${hash}`);
  if (!who) return (await ch.ctx.storage.get(`rgone:${hash}`)) ? { gone: true } : null;
  return (await ch.ctx.storage.get(`rm:${who.room}:${who.member}`)) ? who : null;
}

// Adds a member (or gives an existing one a fresh token) and returns the token, which only works for this room.
async function addMember(ch, name, member, kind) {
  const store = ch.ctx.storage;
  const old = await store.get(`rm:${name}:${member}`);
  if (old) {
    await store.delete(`rtok:${old.tokenHash}`);
    closeTagged(ch, tag(name, member), TAKEN_OVER, "taken_over");
  }
  const token = newToken();
  const tokenHash = await sha256(token);
  await store.put({
    [`rm:${name}:${member}`]: { kind, tokenHash, cursor: old?.cursor ?? 0, joinedAt: old?.joinedAt ?? Date.now() },
    [`rtok:${tokenHash}`]: { room: name, member },
  });
  return token;
}

async function open(ch, handle, name) {
  const store = ch.ctx.storage;
  let room = await store.get(`room:${name}`);
  const created = !room;
  if (!room) {
    if ((await store.list({ prefix: "room:", limit: MAX_ROOMS + 1 })).size >= MAX_ROOMS) return json(507, { error: "too_many_rooms", max: MAX_ROOMS });
    // The epoch starts at the creation time, so a room reopened under the same name never reuses an old epoch.
    room = { createdAt: Date.now(), createdBy: handle, epoch: Date.now(), paused: false, seq: 0, streak: 0, lastAt: Date.now(), gapBefore: null };
    await store.put(`room:${name}`, room);
  } else {
    // A channel member can enter an open room only if it was already in it or someone invited it by name.
    const me = await store.get(`rm:${name}:${handle}`);
    if (!me || me.kind !== "channel") return json(403, { error: "invite_required" });
  }
  const token = await addMember(ch, name, handle, "channel");
  await store.put(`room:${name}`, { ...(await store.get(`room:${name}`)), lastAt: Date.now() });
  await schedule(ch);
  return json(200, { token, created, room: name, member: handle, epoch: room.epoch });
}

async function invite(ch, by, name, invitee) {
  const store = ch.ctx.storage;
  if (!NAME.test(invitee || "")) return json(400, { error: "bad_member_name" });
  if (await store.get(`rm:${name}:${invitee}`)) return json(409, { error: "name_taken" });
  const code = newToken();
  await store.put(`rinv:${await sha256(code)}`, { room: name, name: invitee, by, expires: Date.now() + INVITE_MS });
  await schedule(ch);
  return json(200, { code, room: name, name: invitee, expires_in: INVITE_MS / 1000 });
}

async function accept(ch, code) {
  const store = ch.ctx.storage;
  if (!code) return json(401, { error: "unauthorized" });
  const key = `rinv:${await sha256(code)}`;
  const inv = await store.get(key);
  if (!inv) return json(401, { error: "invite_invalid" });
  await store.delete(key);
  if (inv.expires < Date.now()) return json(401, { error: "invite_expired" });
  const room = await store.get(`room:${inv.room}`);
  if (!room) return json(404, { error: "room_closed" });
  if (await store.get(`rm:${inv.room}:${inv.name}`)) return json(409, { error: "name_taken" });
  const token = await addMember(ch, inv.room, inv.name, "guest");
  return json(200, { token, room: inv.room, member: inv.name, epoch: room.epoch });
}

async function members(ch, name) {
  const out = [];
  for (const [key, m] of await ch.ctx.storage.list({ prefix: `rm:${name}:` })) {
    const member = key.slice(`rm:${name}:`.length);
    out.push({ name: member, kind: m.kind, online: ch.ctx.getWebSockets(tag(name, member)).length > 0 });
  }
  return out;
}

async function snapshot(ch, name, room, member, after, limit) {
  await trim(ch, name, room);
  room = await ch.ctx.storage.get(`room:${name}`);
  const list = await ch.ctx.storage.list({ prefix: `rlog:${name}:`, start: `rlog:${name}:${pad(after + 1)}`, limit });
  const messages = [...list.values()];
  const me = await ch.ctx.storage.get(`rm:${name}:${member}`);
  return {
    room: name,
    epoch: room.epoch,
    paused: !!room.paused,
    closed: false,
    members: await members(ch, name),
    you: { name: member, cursor: me.cursor },
    gapBefore: room.gapBefore,
    messages,
    next: (messages.at(-1)?.seq ?? after) + 1,
  };
}

async function say(ch, name, room, from, { text, wake, onBehalf }) {
  const store = ch.ctx.storage;
  if (room.paused) return json(423, { error: "room_paused" });
  if (typeof text !== "string" || !text.trim()) return json(400, { error: "empty_text" });
  if (text.length > MAX_TEXT) return json(413, { error: "text_too_long", max: MAX_TEXT });
  if (room.streak >= MAX_STREAK) return json(429, { error: "no_human_in_the_loop", max: MAX_STREAK });
  const roster = (await members(ch, name)).map((m) => m.name);
  let targets = [];
  if (wake === "*") targets = roster.filter((m) => m !== from);
  else if (Array.isArray(wake)) {
    for (const m of wake) if (!roster.includes(m)) return json(404, { error: "unknown_member", members: roster });
    targets = [...new Set(wake)].filter((m) => m !== from);
  } else if (wake !== undefined) return json(400, { error: "bad_wake" });

  const seq = room.seq + 1;
  const now = Date.now();
  const msg = { seq, from, onBehalf: onBehalf === "XD" ? "XD" : null, text, ts: now, wake: targets };
  const writes = { [`rlog:${name}:${pad(seq)}`]: msg, [`room:${name}`]: { ...room, seq, streak: room.streak + 1, lastAt: now } };
  // The sender has seen everything up to its own message.
  const me = await store.get(`rm:${name}:${from}`);
  writes[`rm:${name}:${from}`] = { ...me, cursor: seq };
  for (const t of targets) writes[`rwake:${name}:${t}`] = { epoch: room.epoch, seq };
  await store.put(writes);

  const notice = JSON.stringify({ type: "room-wake", room: name, epoch: room.epoch, seq });
  for (const t of targets) {
    for (const ws of ch.ctx.getWebSockets(tag(name, t))) {
      try { ws.send(notice); } catch {}
    }
  }
  await trim(ch, name, await store.get(`room:${name}`));
  await schedule(ch);
  return json(200, { seq, woke: targets });
}

async function seen(ch, name, member, seq) {
  const store = ch.ctx.storage;
  const me = await store.get(`rm:${name}:${member}`);
  const cursor = Number.isInteger(seq) && seq > me.cursor ? seq : me.cursor;
  if (cursor > me.cursor) await store.put(`rm:${name}:${member}`, { ...me, cursor });
  // A notice for a message that arrived after what was read stays.
  const pending = await store.get(`rwake:${name}:${member}`);
  if (pending && pending.seq <= cursor) await store.delete(`rwake:${name}:${member}`);
  return json(200, { ok: true, cursor });
}

// Pausing or resuming moves the epoch on, so every notice issued before it is void.
async function pause(ch, name, room, paused) {
  const store = ch.ctx.storage;
  const pending = await store.list({ prefix: `rwake:${name}:` });
  await store.delete([...pending.keys()]);
  await store.put(`room:${name}`, { ...room, paused, epoch: room.epoch + 1, streak: paused ? room.streak : 0 });
  return json(200, { paused, epoch: room.epoch + 1 });
}

async function leave(ch, name, member) {
  const store = ch.ctx.storage;
  const me = await store.get(`rm:${name}:${member}`);
  await store.delete([`rm:${name}:${member}`, `rtok:${me.tokenHash}`, `rwake:${name}:${member}`]);
  closeTagged(ch, tag(name, member), TAKEN_OVER, "left");
  if (!(await store.list({ prefix: `rm:${name}:`, limit: 1 })).size) return close(ch, name);
  return json(200, { ok: true, closed: false });
}

export async function close(ch, name) {
  const store = ch.ctx.storage;
  const keys = [`room:${name}`];
  const gone = {};
  for (const [key, m] of await store.list({ prefix: `rm:${name}:` })) {
    keys.push(key, `rtok:${m.tokenHash}`);
    gone[`rgone:${m.tokenHash}`] = Date.now();
    closeTagged(ch, tag(name, key.slice(`rm:${name}:`.length)), CLOSED, "closed");
  }
  for (const prefix of [`rlog:${name}:`, `rwake:${name}:`]) keys.push(...(await store.list({ prefix })).keys());
  for (const [key, inv] of await store.list({ prefix: "rinv:" })) if (inv.room === name) keys.push(key);
  for (let i = 0; i < keys.length; i += 128) await store.delete(keys.slice(i, i + 128));
  if (Object.keys(gone).length) await store.put(gone);
  return json(200, { ok: true, closed: true });
}

function listen(ch, req, name, member, room) {
  if (req.headers.get("upgrade") !== "websocket") return json(426, { error: "websocket_required" });
  closeTagged(ch, tag(name, member), REPLACED, "replaced");
  const pair = new WebSocketPair();
  ch.ctx.acceptWebSocket(pair[1], [tag(name, member)]);
  return ch.ctx.storage.get(`rwake:${name}:${member}`).then((pending) => {
    if (pending && pending.epoch === room.epoch && !room.paused) pair[1].send(JSON.stringify({ type: "room-wake", room: name, ...pending }));
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "ccim" } });
  });
}

// Drops record entries older than the retention period and beyond MAX_LOG, and remembers the first seq still kept.
async function trim(ch, name, room) {
  const store = ch.ctx.storage;
  const cutoff = Date.now() - retain(ch);
  const drop = [];
  const all = await store.list({ prefix: `rlog:${name}:` });
  let kept = all.size;
  for (const [key, msg] of all) {
    if (msg.ts >= cutoff && kept <= MAX_LOG) break;
    drop.push(key);
    kept--;
  }
  if (!drop.length) return;
  for (let i = 0; i < drop.length; i += 128) await store.delete(drop.slice(i, i + 128));
  const first = (await store.list({ prefix: `rlog:${name}:`, limit: 1 })).values().next().value;
  await store.put(`room:${name}`, { ...room, gapBefore: first ? first.seq : room.seq + 1 });
}

// The alarm handler. A room nobody has written to or entered for the retention period is closed, the others lose their expired
// messages, and expired invites are dropped. Then the next run is set for whatever expires first.
export async function trimAllRooms(ch) {
  const store = ch.ctx.storage;
  const now = Date.now();
  for (const [key, room] of await store.list({ prefix: "room:" })) {
    if (room.lastAt < now - retain(ch)) await close(ch, key.slice(5));
    else await trim(ch, key.slice(5), room);
  }
  const expired = [...(await store.list({ prefix: "rinv:" }))].filter(([, inv]) => inv.expires < now).map(([k]) => k);
  for (const [key, at] of await store.list({ prefix: "rgone:" })) if (at < now - retain(ch)) expired.push(key);
  for (let i = 0; i < expired.length; i += 128) await store.delete(expired.slice(i, i + 128));
  await schedule(ch, { force: true });
}

// When the next thing expires: a room's oldest message, a room going idle, or an invite. One alarm serves the
// whole channel, so it is only ever moved earlier, except right after it ran.
async function nextDue(ch) {
  const store = ch.ctx.storage;
  let due = Infinity;
  for (const [key, room] of await store.list({ prefix: "room:" })) {
    due = Math.min(due, room.lastAt + retain(ch));
    const first = (await store.list({ prefix: `rlog:${key.slice(5)}:`, limit: 1 })).values().next().value;
    if (first) due = Math.min(due, first.ts + retain(ch));
  }
  for (const inv of (await store.list({ prefix: "rinv:" })).values()) due = Math.min(due, inv.expires);
  for (const at of (await store.list({ prefix: "rgone:" })).values()) due = Math.min(due, at + retain(ch));
  return due;
}

async function schedule(ch, { force } = {}) {
  const due = await nextDue(ch);
  if (due === Infinity) return;
  const at = Math.max(due + 1000, Date.now() + 1000);
  const current = await ch.ctx.storage.getAlarm();
  if (force || current === null || at < current) await ch.ctx.storage.setAlarm(at);
}

function closeTagged(ch, t, code, reason) {
  for (const ws of ch.ctx.getWebSockets(t)) {
    try { ws.close(code, reason); } catch {}
  }
}
