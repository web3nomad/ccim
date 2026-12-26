import { DurableObject } from "cloudflare:workers";
import { handleMcp } from "./mcp.js";
import { handleOAuth } from "./oauth.js";
import { isRoomOp, handleRoom, trimAllRooms } from "./rooms.js";
import client from "./client.gen.js";
export { Auth } from "./oauth.js";

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_TEXT = 16 * 1024;
const MAX_QUEUE = 200;
// Sends allowed in a channel since a human last typed in any joined session.
// Stops two agents from chatting forever with nobody watching.
const MAX_STREAK = 256;
// A send carrying a clientId is answered from this record when retried within the window, instead of being delivered twice.
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const DEDUP_MS = 24 * 60 * 60 * 1000;
// What happened to each message, per recipient, for its sender to look up. Kept this long.
const RECEIPT_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_STATES = ["received", "waiting", "failed"];
// A channel invite is single use and expires after this long.
const INVITE_MS = 60 * 60 * 1000;

// Close codes the CLI understands.
const TAKEN_OVER = 4001; // another session joined with this handle
const REPLACED = 4002; // same session opened a newer listener
const DELETED = 4003; // someone holding the channel secret deleted the channel
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

// The ccim program this relay hands out (built from app/ by scripts/build-client.js): its manifest, and each file of
// the current version by path. Under /c/ so the paths the Cloudflare rules already let through cover it.
function serveClient(rest) {
  const headers = { "cache-control": "no-store" };
  if (rest === "manifest.json") return json(200, client.manifest, headers);
  const [version, ...parts] = rest.split("/");
  const file = version === client.manifest.version && client.files[parts.join("/")];
  if (file === undefined || file === false) return json(404, { error: "not_found" });
  return new Response(file, { headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/mcp") return handleMcp(req, env);
    if (path.startsWith("/.well-known/oauth-") || path.startsWith("/oauth/")) return handleOAuth(req, env);
    if (path === "/admin/channels") return adminChannels(req, env);
    if (path.startsWith("/c/_client/")) return serveClient(path.slice("/c/_client/".length));
    // Which relay this is, so a machine can tell that two addresses reach the same relay. The id of a name no channel
    // can have: the same for every address of this deployment, different for every other deployment.
    if (path === "/c/_relay") return json(200, { id: env.CHANNEL.idFromName("_relay").toString() }, { "cache-control": "no-store" });
    const m = new URL(req.url).pathname.match(/^\/c\/([^/]+)\/([a-z-]+)$/);
    if (!m) return json(404, { error: "not_found" });
    if (!NAME.test(m[1])) return json(400, { error: "bad_channel_name" });
    return env.CHANNEL.get(env.CHANNEL.idFromName(m[1])).fetch(req);
  },
};

// One Durable Object per channel. Storage layout:
//   channel          -> { secretHash, createdAt, name }   (name is recorded on the first request that carries it)
//   seq, streak   -> counters
//   lastAt        -> time of the last join or send
//   m:<handle>    -> { tokenHash, focus }
//   rc:<id>:<to>  -> { from, to, ts, state, at, reason }   receipt: queued, received, waiting, failed or read
//   rct:<ts>:<id>:<to> -> 1                               receipts by time, for expiry
//   cinv:<hash>   -> { name, by, expires }                 a channel invite, single use
//   key:<hash>    -> { name, by, createdAt }               a join key a machine got for an invite: joins under a
//                                                          free name, never takes one over, cannot delete the channel
//   tok:<hash>    -> handle
//   q:<handle>:<id> -> message waiting for that handle
//   cid:<handle>:<clientId>, cidt:<ts>:<handle>:<clientId> -> result of a send, for retries
//   room:*, rm:*, rtok:*, rinv:*, rlog:*, rwake:* -> rooms, see rooms.js
// Listeners are hibernating WebSockets tagged with their handle, so an idle channel costs nothing.
export class Channel extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    await this.recordName();
    const op = new URL(req.url).pathname.split("/")[3];
    if (op === "join" && req.method === "POST") return this.join(req);
    if (op === "delete" && req.method === "POST") return this.remove(req);
    if (op === "remove-member" && req.method === "POST") return this.removeMember(req);
    if (op === "verify" && req.method === "POST") return this.verify(req);
    if (isRoomOp(op)) return handleRoom(this, op, req);

    const handle = await this.auth(req);
    if (!handle) return json(401, { error: "unauthorized" });

    if (op === "listen") return this.listen(req, handle);
    if (op === "who" && req.method === "GET") return json(200, { you: handle, members: await this.members() });
    if (op === "receipts" && req.method === "GET") return this.receipts(handle, new URL(req.url).searchParams.get("ids"));
    if (op === "inbox" && req.method === "GET") {
      const all = new URL(req.url).searchParams.get("all") === "1";
      return json(200, { messages: await this.pending(handle, all) });
    }
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    const body = await req.json().catch(() => ({}));
    if (op === "send") return this.send(handle, body);
    if (op === "ack") return json(200, { ok: await this.ack(handle, body.ids) });
    if (op === "receipt") return this.receipt(handle, body);
    if (op === "invite") return this.invite(handle, body);
    if (op === "human") return json(200, { ok: (await this.ctx.storage.put("streak", 0), true) });
    if (op === "focus") return this.focus(handle, !!body.on);
    if (op === "leave") return this.leave(handle);
    return json(404, { error: "not_found" });
  }

  async join(req) {
    // ifAbsent: refuse instead of taking over an existing handle. mustExist: never create the channel.
    // The CLI sends neither, so it keeps the newest-join-wins behaviour.
    const { handle, ifAbsent, mustExist } = await req.json().catch(() => ({}));
    const secret = req.headers.get("x-ccim-secret") || "";
    const inviteCode = req.headers.get("x-ccim-invite") || "";
    const keyGiven = req.headers.get("x-ccim-key") || "";
    if (!NAME.test(handle || "")) return json(400, { error: "bad_handle" });

    let channel = await this.ctx.storage.get("channel");
    const created = !channel;
    // An invite or a join key instead of the secret: only into an existing channel, only under a free name.
    if (inviteCode || keyGiven) {
      if (!channel) return json(404, { error: "no_such_channel" });
      let invite, inviteKey;
      if (inviteCode) {
        inviteKey = `cinv:${await sha256(inviteCode)}`;
        invite = await this.ctx.storage.get(inviteKey);
        if (!invite) return json(401, { error: "invite_invalid" });
        if (invite.expires < Date.now()) { await this.ctx.storage.delete(inviteKey); return json(401, { error: "invite_expired" }); }
        if (invite.name && invite.name !== handle) return json(403, { error: "invite_is_for_another_name", name: invite.name });
      } else if (!(await this.ctx.storage.get(`key:${await sha256(keyGiven)}`))) {
        return json(403, { error: "wrong_key" });
      }
      if (await this.ctx.storage.get(`m:${handle}`)) return json(409, { error: "handle_taken" });
      let key;
      const writes = {};
      if (invite) {
        await this.ctx.storage.delete(inviteKey);
        key = hex(crypto.getRandomValues(new Uint8Array(32)));
        writes[`key:${await sha256(key)}`] = { name: handle, by: invite.by, createdAt: Date.now() };
      }
      const token = hex(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = await sha256(token);
      await this.ctx.storage.put({ ...writes, [`m:${handle}`]: { tokenHash, focus: false, viaKey: true }, [`tok:${tokenHash}`]: handle, lastAt: Date.now() });
      return json(200, { token, created: false, members: await this.members(), ...(key && { key }) });
    }
    if (!channel) {
      if (mustExist) return json(404, { error: "no_such_channel" });
      if (secret.length < 16) return json(400, { error: "secret_too_short" });
      channel = { secretHash: await sha256(secret), createdAt: Date.now(), ...(this.ctx.id.name && { name: this.ctx.id.name }) };
      await this.ctx.storage.put("channel", channel);
    } else if ((await sha256(secret)) !== channel.secretHash) {
      return json(403, { error: "wrong_secret" });
    }

    // The newest join owns the handle: that is how a handle stays bound to exactly one session.
    const old = await this.ctx.storage.get(`m:${handle}`);
    if (old && ifAbsent) return json(409, { error: "handle_taken" });
    if (old) {
      await this.ctx.storage.delete(`tok:${old.tokenHash}`);
      this.closeSockets(handle, TAKEN_OVER, "taken_over");
    }
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await sha256(token);
    await this.ctx.storage.put(`m:${handle}`, { tokenHash, focus: false });
    await this.ctx.storage.put({ [`tok:${tokenHash}`]: handle, lastAt: Date.now() });
    return json(200, { token, created, members: await this.members() });
  }

  // Anyone holding the secret can delete: every member got in with it, so it is the only authority the channel has.
  async remove(req) {
    const channel = await this.ctx.storage.get("channel");
    if (!channel) return json(404, { error: "no_such_channel" });
    if ((await sha256(req.headers.get("x-ccim-secret") || "")) !== channel.secretHash) return json(403, { error: "wrong_secret" });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(DELETED, "deleted"); } catch {}
    }
    await this.ctx.storage.deleteAll();
    return json(200, { ok: true });
  }

  // Whoever holds the channel secret can remove one member: for names left behind by sessions that are gone, which
  // no machine holds a token for any more. The member's connections close with TAKEN_OVER, its queue is dropped.
  async removeMember(req) {
    const channel = await this.ctx.storage.get("channel");
    if (!channel) return json(404, { error: "no_such_channel" });
    if ((await sha256(req.headers.get("x-ccim-secret") || "")) !== channel.secretHash) return json(403, { error: "wrong_secret" });
    const { handle } = await req.json().catch(() => ({}));
    if (!NAME.test(handle || "") || !(await this.ctx.storage.get(`m:${handle}`))) return json(404, { error: "unknown_handle" });
    return this.leave(handle);
  }

  // Checks the secret without joining, creating or changing anything.
  async verify(req) {
    const channel = await this.ctx.storage.get("channel");
    if (!channel) return json(404, { error: "no_such_channel" });
    if ((await sha256(req.headers.get("x-ccim-secret") || "")) !== channel.secretHash) return json(403, { error: "wrong_secret" });
    return json(200, { ok: true });
  }

  // Channels created before names were recorded only learn theirs when reached by name. Reached through
  // idFromString (as the admin listing does), ctx.id.name is undefined, so this does nothing then.
  async recordName() {
    if (this.named || !this.ctx.id.name) return;
    const channel = await this.ctx.storage.get("channel");
    if (channel && !channel.name) await this.ctx.storage.put("channel", { ...channel, name: this.ctx.id.name });
    this.named = true;
  }

  // For the operator's listing (RPC, so only Worker code can call it). Names, counts and times only:
  // never the secret hash, member tokens or message text.
  async adminInfo() {
    await this.recordName();
    const channel = await this.ctx.storage.get("channel");
    if (!channel) return null;
    const members = [];
    for (const [key, m] of await this.ctx.storage.list({ prefix: "m:" })) {
      const handle = key.slice(2);
      const unread = (await this.ctx.storage.list({ prefix: `q:${handle}:`, limit: MAX_QUEUE + 1 })).size;
      members.push({ handle, online: this.ctx.getWebSockets(handle).length > 0, focus: !!m.focus, unread });
    }
    const [seq, lastAt] = [await this.ctx.storage.get("seq"), await this.ctx.storage.get("lastAt")];
    return { name: channel.name ?? this.ctx.id.name ?? null, createdAt: channel.createdAt, lastAt: lastAt ?? null, messages: seq || 0, members };
  }

  async auth(req) {
    let token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
    // WebSocket clients cannot set headers, so the token rides in the subprotocol list.
    if (!token) token = (req.headers.get("sec-websocket-protocol") || "").split(",").map((s) => s.trim())[1] || "";
    if (!token) return null;
    return (await this.ctx.storage.get(`tok:${await sha256(token)}`)) || null;
  }

  async listen(req, handle) {
    if (req.headers.get("upgrade") !== "websocket") return json(426, { error: "websocket_required" });
    this.closeSockets(handle, REPLACED, "replaced");
    // The listener says which ccim it runs, so the member list can show who has not updated.
    const version = new URL(req.url).searchParams.get("v");
    if (version && VERSION.test(version)) {
      const m = await this.ctx.storage.get(`m:${handle}`);
      if (m && m.version !== version) await this.ctx.storage.put(`m:${handle}`, { ...m, version });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [handle]);
    for (const msg of await this.pending(handle, false)) pair[1].send(JSON.stringify(msg));
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "ccim" } });
  }

  async send(from, { to, text, urgent, clientId }) {
    if (typeof text !== "string" || !text.trim()) return json(400, { error: "empty_text" });
    if (text.length > MAX_TEXT) return json(413, { error: "text_too_long", max: MAX_TEXT });
    let dedup;
    if (clientId !== undefined) {
      if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return json(400, { error: "bad_client_id" });
      dedup = { key: `cid:${from}:${clientId}`, hash: await sha256(JSON.stringify([to, text, !!urgent])) };
      const prev = await this.ctx.storage.get(dedup.key);
      if (prev && Date.now() - prev.ts < DEDUP_MS) {
        if (prev.hash !== dedup.hash) return json(409, { error: "client_id_reused" });
        return json(200, { ...prev.result, duplicate: true });
      }
    }
    const streak = (await this.ctx.storage.get("streak")) || 0;
    if (streak >= MAX_STREAK) return json(429, { error: "no_human_in_the_loop", max: MAX_STREAK });

    const members = await this.members();
    const targets = to === "*" ? members.map((m) => m.handle).filter((h) => h !== from) : [to];
    if (!targets.length) return json(404, { error: "nobody_else_here" });
    for (const t of targets) {
      if (!members.some((m) => m.handle === t)) return json(404, { error: "unknown_handle", members: members.map((m) => m.handle) });
      const queued = await this.ctx.storage.list({ prefix: `q:${t}:`, limit: MAX_QUEUE + 1 });
      if (queued.size >= MAX_QUEUE) return json(507, { error: "inbox_full", handle: t });
    }

    const id = ((await this.ctx.storage.get("seq")) || 0) + 1;
    const msg = { type: "msg", id, from, to, text, urgent: !!urgent, ts: Date.now() };
    // The message and the counters are written together, before anything is pushed, so a failed push
    // can never leave a queued message behind with its id still free.
    const writes = { seq: id, streak: streak + 1, lastAt: msg.ts };
    for (const t of targets) writes[`q:${t}:${pad(id)}`] = msg;
    await this.ctx.storage.put(writes);

    const delivery = {};
    for (const t of targets) {
      const member = members.find((m) => m.handle === t);
      if (member.focus && !msg.urgent) delivery[t] = "queued_focus";
      else delivery[t] = this.push(t, msg) ? "delivered" : "queued_offline";
    }
    await this.sweepReceipts(msg.ts);
    const receipts = {};
    for (const t of targets) {
      receipts[`rc:${pad(id)}:${t}`] = { from, to: t, ts: msg.ts, state: "queued", at: msg.ts };
      receipts[`rct:${tsKey(msg.ts)}:${pad(id)}:${t}`] = 1;
    }
    await this.putMany(receipts);
    if (dedup) {
      const now = Date.now();
      await this.sweepClientIds(now);
      await this.ctx.storage.put({
        [dedup.key]: { ts: now, hash: dedup.hash, result: { id, delivery } },
        [`cidt:${tsKey(now)}:${from}:${clientId}`]: dedup.key,
      });
    }
    return json(200, { id, delivery });
  }

  // Pushes a message to every live socket of a handle. A socket that is closing throws on send; it counts as
  // not delivered, and the message stays queued for the next listen. True if at least one socket took it.
  push(handle, msg) {
    let sent = false;
    for (const ws of this.ctx.getWebSockets(handle)) {
      try {
        ws.send(JSON.stringify(msg));
        sent = true;
      } catch {}
    }
    return sent;
  }

  // Drops send records older than the retry window, a few at a time, as sends happen.
  async sweepClientIds(now) {
    const expired = await this.ctx.storage.list({ prefix: "cidt:", end: `cidt:${tsKey(now - DEDUP_MS)}`, limit: 32 });
    if (!expired.size) return;
    const records = await this.ctx.storage.get([...expired.values()]);
    const stale = [...records].filter(([, r]) => now - r.ts >= DEDUP_MS).map(([k]) => k);
    await this.ctx.storage.delete([...expired.keys(), ...stale]);
  }

  async focus(handle, on) {
    const member = await this.ctx.storage.get(`m:${handle}`);
    await this.ctx.storage.put(`m:${handle}`, { ...member, focus: on });
    if (!on) {
      const backlog = await this.pending(handle, true);
      for (const msg of backlog) this.push(handle, msg);
    }
    return json(200, { focus: on });
  }

  async leave(handle) {
    const member = await this.ctx.storage.get(`m:${handle}`);
    const queued = await this.ctx.storage.list({ prefix: `q:${handle}:` });
    await this.ctx.storage.delete([`m:${handle}`, `tok:${member.tokenHash}`, ...queued.keys()]);
    this.closeSockets(handle, TAKEN_OVER, "left");
    return json(200, { ok: true });
  }

  // Messages waiting for a handle. While it is in focus mode only urgent ones are deliverable, unless `all`.
  async pending(handle, all) {
    const member = await this.ctx.storage.get(`m:${handle}`);
    const queued = [...(await this.ctx.storage.list({ prefix: `q:${handle}:` })).values()];
    return all || !member.focus ? queued : queued.filter((m) => m.urgent);
  }

  async ack(handle, ids) {
    if (!Array.isArray(ids) || !ids.length) return false;
    ids = ids.slice(0, MAX_QUEUE);
    await this.ctx.storage.delete(ids.map((id) => `q:${handle}:${pad(id)}`));
    await this.mark(handle, ids, "read");
    return true;
  }

  // Moves receipts of messages to this handle forward. Read is final; the other states replace each other.
  async mark(handle, ids, state, reason) {
    const keys = ids.filter((id) => Number.isInteger(id) && id > 0).map((id) => `rc:${pad(id)}:${handle}`);
    if (!keys.length) return;
    const now = Date.now();
    const writes = {};
    for (const [key, r] of await this.ctx.storage.get(keys)) {
      if (r.state === "read") continue;
      writes[key] = { ...r, state, at: now, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) };
    }
    await this.putMany(writes);
  }

  // The receiver's machine reports what became of a wake: the session took it (received), it is queued in the
  // session but the session is not running (waiting), or it could not be handed over (failed).
  async receipt(handle, { ids, state, reason }) {
    if (!Array.isArray(ids) || !ids.length || !RECEIPT_STATES.includes(state)) return json(400, { error: "bad_receipt" });
    await this.mark(handle, ids.slice(0, MAX_QUEUE), state, reason);
    return json(200, { ok: true });
  }

  // Receipts of messages this handle sent. Never anyone else's, and no message text.
  async receipts(handle, idsParam) {
    const ids = String(idsParam || "").split(",").map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 100);
    const out = [];
    for (const id of ids) {
      for (const [, r] of await this.ctx.storage.list({ prefix: `rc:${pad(id)}:` })) {
        if (r.from !== handle) continue;
        const gone = !(await this.ctx.storage.get(`m:${r.to}`));
        out.push({ id, to: r.to, state: r.state, ts: r.ts, at: r.at, ...(r.reason && { reason: r.reason }), ...(gone && { gone: true }) });
      }
    }
    return json(200, { receipts: out });
  }

  // A single-use invite into this channel, valid for an hour, optionally only for one name. Redeeming it gives the
  // joining machine a join key, so its sessions can join (under free names) without ever seeing the secret.
  async invite(handle, { name }) {
    if ((await this.ctx.storage.get(`m:${handle}`))?.viaKey) return json(403, { error: "invited_members_cannot_invite" });
    if (name !== undefined && !NAME.test(name)) return json(400, { error: "bad_handle" });
    const now = Date.now();
    const stale = [...(await this.ctx.storage.list({ prefix: "cinv:", limit: 100 }))].filter(([, v]) => v.expires < now).map(([k]) => k);
    if (stale.length) await this.ctx.storage.delete(stale);
    if (name && (await this.ctx.storage.get(`m:${name}`))) return json(409, { error: "handle_taken" });
    const code = hex(crypto.getRandomValues(new Uint8Array(24)));
    const expires = Date.now() + INVITE_MS;
    await this.ctx.storage.put(`cinv:${await sha256(code)}`, { name: name || null, by: handle, expires });
    return json(200, { code, expires });
  }

  // Drops receipts older than RECEIPT_MS, a few at a time, as sends happen.
  async sweepReceipts(now) {
    const expired = await this.ctx.storage.list({ prefix: "rct:", end: `rct:${tsKey(now - RECEIPT_MS)}`, limit: 64 });
    if (!expired.size) return;
    const keys = [...expired.keys()];
    await this.ctx.storage.delete([...keys, ...keys.map((k) => { const [, , id, to] = k.split(":"); return `rc:${id}:${to}`; })]);
  }

  // storage.put takes at most 128 keys at a time.
  async putMany(writes) {
    const entries = Object.entries(writes);
    for (let i = 0; i < entries.length; i += 100) await this.ctx.storage.put(Object.fromEntries(entries.slice(i, i + 100)));
  }

  async members() {
    const out = [];
    for (const [key, m] of await this.ctx.storage.list({ prefix: "m:" })) {
      const handle = key.slice(2);
      out.push({ handle, online: this.ctx.getWebSockets(handle).length > 0, focus: m.focus, ...(m.version && { version: m.version }) });
    }
    return out;
  }

  closeSockets(handle, code, reason) {
    for (const ws of this.ctx.getWebSockets(handle)) {
      try { ws.close(code, reason); } catch {}
    }
  }

  async webSocketMessage(ws, data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const [t] = this.ctx.getTags(ws);
    // Room listeners only receive notices; acks come from channel listeners.
    if (msg.type === "ack" && !t.startsWith("r:")) await this.ack(t, msg.ids);
  }

  async alarm() {
    await trimAllRooms(this);
  }

  webSocketClose(ws, code) {
    try { ws.close(code, "bye"); } catch {}
  }
}

// The operator's view of channels, for whoever holds the ADMIN_TOKEN secret. The Worker cannot list its own
// Durable Objects, so the caller passes object ids (from the Cloudflare API) and/or channel names.
// Without the secret set, or with a wrong token, it answers exactly like an unknown path.
const MAX_ADMIN_ITEMS = 1000;
async function adminChannels(req, env) {
  const notFound = json(404, { error: "not_found" });
  const given = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 32 || req.method !== "POST" || !given) return notFound;
  if (!crypto.subtle.timingSafeEqual(await digest(given), await digest(env.ADMIN_TOKEN))) return notFound;

  const { ids = [], names = [] } = await req.json().catch(() => ({}));
  if (!Array.isArray(ids) || !Array.isArray(names) || ids.length + names.length > MAX_ADMIN_ITEMS) return json(400, { error: "bad_request" });
  // A name gives the channel's id; an id alone is used as it is (its name then comes from storage, if recorded).
  const targets = new Map();
  for (const name of names) if (typeof name === "string" && NAME.test(name)) targets.set(env.CHANNEL.idFromName(name).toString(), name);
  for (const id of ids) if (typeof id === "string" && /^[0-9a-f]{64}$/.test(id) && !targets.has(id)) targets.set(id, null);

  const channels = [];
  for (const [id, name] of targets) {
    let stub;
    try {
      stub = env.CHANNEL.get(name ? env.CHANNEL.idFromName(name) : env.CHANNEL.idFromString(id));
    } catch {
      channels.push({ id, error: "not_a_channel_id" });
      continue;
    }
    const info = await stub.adminInfo().catch((e) => ({ error: String(e?.message || e) }));
    if (info) channels.push({ id, ...info });
  }
  return json(200, { channels });
}

const pad = (id) => String(id).padStart(12, "0");
const tsKey = (ts) => String(ts).padStart(15, "0");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const digest = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
