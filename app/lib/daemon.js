"use strict";
// The daemon: one process per machine, the only receiver. It keeps a WebSocket per channel binding and per room
// membership of every session it can wake, puts what arrives into that session's mail folder, and wakes the session
// with a notice that carries no text. It also does what the hooks leave to it: telling the relay what was read and
// when a person typed, and fetching what focus mode held back once a turn ends.
//
// On a machine where ccim is installed it runs as a service (launchd, systemd); elsewhere hooks and commands start
// it. A newer daemon replaces an older one; the service's daemon replaces any other.
const crypto = require("crypto");
const { spawn } = require("child_process");
const { fs, path, HOME, VERSION, T, readJson, writeJson, alive, sleep, newer, logEvent, daemonLog, cleanEnv } = require("./base");
const { allSessions, loadSession, saveSession, bindingApi, bindingsOf, api } = require("./sessions");
const { claudeAgentsAsync, claudeRespawn, socketAlive, postToInbox, wake } = require("./clients");
const { wakeNote } = require("./format");
const { allMemberships, loadRooms, roomKey, roomApi, dropMembership } = require("./rooms");
const mail = require("./mail");

const DAEMON = path.join(HOME, "daemon.json");
// Whether the daemon reaches each relay it connects to: { pid, relays: { <address>: { up, since } } }. Written when
// that changes; it counts only while the daemon that wrote it runs.
const LINKS = path.join(HOME, "relays.json");
const unreachable = () => {
  const d = running();
  const l = d && readJson(LINKS, null);
  if (!l || l.pid !== d.pid) return [];
  return Object.entries(l.relays || {}).filter(([, x]) => x.up === false).map(([relay, x]) => ({ relay, since: x.since }));
};
const DAEMON_LOCK = path.join(HOME, "daemon.lock");
const ENTRY = path.join(__dirname, "..", "ccim.js");

const running = () => { const d = readJson(DAEMON, null); return d && alive(d.pid) ? d : null; };

// Makes sure a daemon of this version or newer runs. Returns true, or "deferred" inside Codex's sandbox (a process
// started there could not reach the network or run `codex queue`; the hooks, which run outside it, start it).
function ensureDaemon() {
  if (process.env.CODEX_SANDBOX) return "deferred";
  const d = running();
  if (d && !newer(VERSION, d.version)) return true;
  if (require("./service").restart()) return true;
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  spawn(process.execPath, [ENTRY, "daemon", "run"], { detached: true, stdio: "ignore", env: cleanEnv() }).unref();
  return true;
}

function takeLock(service) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
      fs.writeFileSync(DAEMON_LOCK, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      const pid = Number(fs.readFileSync(DAEMON_LOCK, "utf8") || 0);
      if (alive(pid) && pid !== process.pid) {
        const d = readJson(DAEMON, null);
        const older = d?.pid === pid && newer(VERSION, d.version);
        // The service's daemon takes over from a daemon a hook started, unless that one is newer.
        const yields = service && d?.pid === pid && !d.service && !newer(d.version, VERSION);
        if (older || yields) { try { process.kill(pid); } catch {} return waitLock(pid, service); }
        return false;
      }
      fs.rmSync(DAEMON_LOCK, { force: true });
    }
  }
  return false;
}
async function waitLock(pid, service) {
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
  fs.rmSync(DAEMON_LOCK, { force: true });
  return takeLock(service);
}

// One WebSocket to the relay, until it closes. Resolves with { code, wasOpen }. A connection that does not open
// within CONNECT_MS, or stops answering pings, counts as closed (1006) even if no close ever arrives: a network
// drop can leave either hanging forever, and the watcher would then never reconnect.
const connect = (url, token, label, onMessage, conn) =>
  new Promise((resolve) => {
    let wasOpen = false, ping, lastPong = Date.now(), done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(opening);
      clearInterval(ping);
      try { conn.ws.close(); } catch {}
      daemonLog({ ev: "closed", ...label, code, wasOpen });
      resolve({ code, wasOpen });
    };
    const ws = (conn.ws = new WebSocket(url, ["ccim", token]));
    const opening = setTimeout(() => finish(1006), T.CONNECT_MS);
    ws.onopen = () => {
      wasOpen = true;
      conn.opened?.();
      clearTimeout(opening);
      daemonLog({ ev: "open", ...label });
      ping = setInterval(() => {
        if (Date.now() - lastPong > 2.5 * T.PING_MS) return finish(1006);
        try { ws.send("ping"); } catch {}
      }, T.PING_MS);
    };
    ws.onmessage = ({ data }) => {
      lastPong = Date.now();
      if (data === "pong") return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      onMessage(msg);
    };
    ws.onerror = () => {};
    ws.onclose = ({ code }) => finish(code);
  });

// The messages a binding has unread on the relay, focus-held ones included, into the mail folder. Returns how many
// were new here. Used when a turn ends (what focus mode held back) and by `ccim inbox`.
async function syncFromRelay(sid, s = loadSession(sid)) {
  let added = 0;
  for (const b of bindingsOf(s)) {
    const res = await api(b, "GET", "inbox?all=1", null, 5000).catch(() => null);
    if (res?.status === 401) { require("./sessions").dropBinding(sid, b.channel, b.token); mail.dropChannel(sid, b.channel); continue; }
    for (const m of res?.messages || []) if (mail.store(sid, msgItem(b, m))) added++;
  }
  return added;
}
const msgItem = (b, m) => ({ kind: "msg", channel: b.channel, handle: b.handle, id: m.id, from: m.from, to: m.to, urgent: !!m.urgent, ts: m.ts, text: m.text });

async function runDaemon(args = []) {
  const service = args.includes("--service");
  if (!(await takeLock(service))) return;
  writeJson(DAEMON, { pid: process.pid, version: VERSION, file: ENTRY, service, startedAt: Date.now() });
  const release = () => {
    if (readJson(DAEMON, null)?.pid === process.pid) fs.rmSync(DAEMON, { force: true });
    if (fs.existsSync(DAEMON_LOCK) && Number(fs.readFileSync(DAEMON_LOCK, "utf8")) === process.pid) fs.rmSync(DAEMON_LOCK, { force: true });
  };
  process.on("SIGTERM", () => { release(); process.exit(0); });
  process.on("exit", release);
  daemonLog({ ev: "started", version: VERSION, service });

  const watchers = new Map(); // key -> { id, stop }
  const links = new Map(); // relay address -> { open: connections open now, up, since }
  const saveLinks = () => writeJson(LINKS, { pid: process.pid, relays: Object.fromEntries([...links].filter(([, x]) => x.up !== null).map(([r, x]) => [r, { up: x.up, since: x.since }])) });
  const sockets = new Map(); // socket path -> { ok, at }
  // session -> Map of mail item name -> { at, writer, told }: the wakes sent for an item that no turn took yet.
  // `writer`: another process writes the (Codex) thread; `told`: the sender heard it waits.
  const woken = new Map();
  // mail item name -> how often the session was woken again for it after a turn that had it did not end. At most
  // HAND_TRIES: a session whose stop hook never runs is not woken forever.
  const rehanded = new Map();
  const HAND_TRIES = 3;
  const staleHand = (sid) => mail.handing(sid).filter((it) => Date.now() - it.handedAt > T.HAND_MS && (rehanded.get(`${sid}/${it.name}`) || 0) < HAND_TRIES);
  const timers = new Map(); // session -> pending wake timer
  const waking = new Set(); // sessions a wake is being handed to right now (an OpenClaw wake takes seconds)
  const seen = new Map(); // `${session}:turn|human` -> marker time handled

  // Whether a session can be woken comes from ccim's own record of it (its hooks write it); the clients' records are
  // read only when a wake needs them. A session that did nothing for IDLE_MS is not woken: its messages wait.
  const active = (s) => Date.now() - (s.seenAt || 0) < T.IDLE_MS;
  // A Claude Code background session whose inbox is gone (stopped or finished) is restarted in place when a message
  // comes, like a Codex thread nobody has open.
  const respawnable = (s) => s.host === "claude" && s.kind === "background" && active(s);
  const inboxAlive = async (sock) => {
    if (!sock) return false;
    const c = sockets.get(sock);
    if (c && Date.now() - c.at < 15000) return c.ok;
    const ok = await socketAlive(sock);
    sockets.set(sock, { ok, at: Date.now() });
    return ok;
  };
  const reachable = async (sid, s) => {
    if (s.host === "codex") return active(s);
    if (s.host === "openclaw") return !!s.openclaw;
    return (await inboxAlive(s.inbox?.socket)) || respawnable(s);
  };

  // Restarts the session (`claude respawn`: same id, no copy), waits for its start hook to record the new inbox, then
  // wakes it there. Claude Code's list is read again first: a session that is running is never restarted.
  const respawnWake = async (sid, s, text) => {
    const now = await claudeAgentsAsync();
    if (!now) return { state: "failed", reason: "Claude Code's list of background sessions could not be read" };
    const a = now.find((x) => x.sessionId === sid);
    if (!a) {
      // Removed (`claude rm`): its names go.
      await require("./tidy").retireSession(sid, "Claude Code session removed");
      return { state: "failed", reason: "the session was removed from Claude Code" };
    }
    if (!a.pid) {
      const r = await claudeRespawn(a.id);
      if (!r.ok) return { state: "failed", reason: r.reason };
      daemonLog({ ev: "respawn", session: sid, id: a.id });
    }
    const old = a.pid ? null : s.inbox?.socket;
    for (const end = Date.now() + T.RESPAWN_MS; Date.now() < end; await sleep(500)) {
      const sock = loadSession(sid)?.inbox;
      if (!sock?.socket || sock.socket === old || !(await socketAlive(sock.socket))) continue;
      sockets.delete(sock.socket);
      return (await postToInbox(sock.socket, sock.token, text)) ? { state: "queued" } : { state: "failed", reason: "the session's inbox did not take the wake" };
    }
    return { state: "failed", reason: "the session was restarted but its inbox did not come up" };
  };

  // Wakes a session for the items in its mail folder it was not woken for yet: once per burst, retried with
  // backoff when the session does not take the notice. The sender's side hears how it went (receipts).
  const scheduleWake = (sid, delay = T.BATCH_MS) => {
    if (timers.has(sid) || waking.has(sid)) return;
    timers.set(sid, setTimeout(() => { timers.delete(sid); doWake(sid, 0).catch(() => {}); }, delay));
  };
  // One wake per session at a time: while one is being handed over, the scan must not start another.
  const doWake = async (sid, tries) => {
    if (waking.has(sid)) return;
    waking.add(sid);
    try { await wakeOnce(sid, tries); } finally { waking.delete(sid); }
  };
  const wakeOnce = async (sid, tries) => {
    const s = loadSession(sid);
    if (!s) return;
    const done = woken.get(sid) || new Map();
    // What waits, and what an interrupted turn had (in hand/ for longer than HAND_MS: no turn ended since).
    const stale = staleHand(sid).map((it) => ({ ...it, name: `hand:${it.name}`, item: it.name }));
    let fresh = [...mail.pending(sid).filter((it) => it.kind !== "notice"), ...stale].filter((it) => !done.has(it.name));
    // A room call is void once the room was paused, resumed or reopened.
    for (const it of fresh.filter((x) => x.kind === "room")) {
      const m = loadRooms(sid).memberships.find((x) => roomKey(x) === `${it.channel}/${it.room}`);
      const st = m && (await roomApi(m, "GET", "room-state", null, 5000).catch(() => null));
      if (st && st.status === 200 && !st.paused && st.epoch === it.epoch) continue;
      if (!m || st) { mail.drop(sid, it); fresh = fresh.filter((x) => x !== it); }
    }
    if (!fresh.length || !(await reachable(sid, s))) return;
    const msgs = fresh.filter((x) => x.kind === "msg");
    // OpenClaw has no hook that attaches the messages: the note says how to read them.
    const text = wakeNote(fresh, { readWith: s.host === "openclaw" ? `CCIM_SESSION=${sid} ${s.openclaw?.cli || "ccim"} inbox` : undefined });
    const r = s.host === "claude" && !(await socketAlive(s.inbox?.socket)) && respawnable(s) ? await respawnWake(sid, s, text) : await wake(s, sid, text);
    if (r.state === "failed") daemonLog({ ev: "wake-failed", session: sid, try: tries + 1, reason: r.reason });
    if (r.state === "failed" && tries < T.RETRY_MS.length) {
      timers.set(sid, setTimeout(() => { timers.delete(sid); doWake(sid, tries + 1).catch(() => {}); }, T.RETRY_MS[tries]));
      return;
    }
    // The wake went out (or was given up). It counts only once a turn takes the items (see follow()); until then the
    // sender's side hears "waiting" or "failed".
    for (const it of fresh) done.set(it.name, { at: Date.now(), writer: r.writer || null, told: r.state !== "queued" });
    for (const it of fresh.filter((x) => x.item)) rehanded.set(`${sid}/${it.item}`, (rehanded.get(`${sid}/${it.item}`) || 0) + 1);
    woken.set(sid, done);
    daemonLog({ ev: "wake", session: sid, state: r.state, items: fresh.length, ...(r.writer && { writer: r.writer.pid }) });
    if (r.state !== "queued") report(sid, s, msgs, r.state, r.reason);
  };

  // Messages this machine's sessions sent: a sender hears, attached to its next turn (not woken), when one failed or
  // no turn took it within NOTICE_MS. Followed until read, or for SENT_KEEP_MS.
  const followSent = async () => {
    for (const sid of mail.sessionsWithSent()) {
      const s = loadSession(sid);
      const recs = mail.sentList(sid);
      if (!s) { recs.forEach(mail.sentDone); continue; }
      for (const channel of new Set(recs.map((r) => r.channel))) {
        const b = s.bindings[channel];
        const mine = recs.filter((r) => r.channel === channel);
        if (!b) { mine.forEach(mail.sentDone); continue; }
        const res = await api(bindingApi(b, channel), "GET", `receipts?ids=${[...new Set(mine.map((r) => r.id))].slice(0, 100).join(",")}`, null, 5000).catch(() => null);
        if (res?.status !== 200) continue;
        for (const rec of mine) {
          const r = res.receipts.find((x) => x.id === rec.id && x.to === rec.to);
          const age = Date.now() - rec.at;
          if (!r || r.state === "read" || age > T.SENT_KEEP_MS) { mail.sentDone(rec); continue; }
          const stuck = r.state === "failed" || (r.state !== "received" && age > T.NOTICE_MS);
          if (!stuck || rec.told) continue;
          mail.store(sid, { kind: "notice", channel, handle: b.handle, id: rec.id, to: rec.to, state: r.state === "failed" ? "failed" : "waiting", reason: r.reason || (r.state === "queued" ? "their machine has not reported a wake" : "no turn has taken it yet"), ts: Date.now() });
          daemonLog({ ev: "notice", session: sid, channel, id: rec.id, to: rec.to, state: r.state });
          if (r.state === "failed") mail.sentDone(rec);
          else mail.sentUpdate(rec, { told: true });
        }
      }
    }
  };

  // Tells the relay (and this machine's log) what became of messages to a session.
  const report = (sid, s, msgs, state, reason) => {
    for (const c of new Set(msgs.map((x) => x.channel))) {
      const ids = msgs.filter((x) => x.channel === c).map((x) => x.id);
      const b = s.bindings[c];
      if (b) api(bindingApi(b, c), "POST", "receipt", { ids, state, reason: state === "received" ? undefined : reason }, 5000).catch(() => {});
      logEvent({ ev: state, channel: c, ids, from: [...new Set(msgs.filter((x) => x.channel === c).map((x) => x.from))], to: { session: sid, handle: b?.handle }, ...(state !== "received" && reason && { reason }) });
    }
  };

  // After a wake: an item a turn took was received. One no turn took within CONFIRM_MS is reported waiting, once.
  // When the process that held a Codex thread let go, the thread is woken again.
  const follow = (sid, s) => {
    const done = woken.get(sid);
    if (!done?.size) return;
    const waitingNow = new Set(mail.pending(sid).map((it) => it.name));
    const handNow = new Map(mail.handing(sid).map((it) => [it.name, it]));
    const taken = [];
    for (const [name, w] of done) {
      const item = name.startsWith("hand:") ? name.slice(5) : name;
      if (name.startsWith("hand:") ? !handNow.has(item) || handNow.get(item).handedAt > w.at : !waitingNow.has(name)) {
        done.delete(name);
        if (!name.startsWith("hand:")) taken.push(name);
        continue;
      }
      if (w.writer && !alive(w.writer.pid)) {
        done.delete(name); // woken again by the scan
        continue;
      }
      if (!w.told && Date.now() - w.at > T.CONFIRM_MS) {
        w.told = true;
        const it = mail.pending(sid).find((x) => x.name === name);
        const why = s.host === "codex" ? "Codex has not started a turn for it yet" : s.host === "openclaw" ? "the OpenClaw session has not read it yet" : "the session has not started a turn for it yet (it may be busy)";
        if (it?.kind === "msg") report(sid, s, [it], "waiting", why);
      }
    }
    if (taken.length) {
      // Read already (`ccim inbox` printed them): the ack reports that.
      const msgs = mail.handing(sid).filter((it) => it.kind === "msg" && taken.includes(it.name));
      if (msgs.length) report(sid, s, msgs, "received");
    }
  };

  // Reconnects with backoff until the watcher is stopped, `still()` says it is no longer wanted, or the relay says
  // the membership is gone (4001: taken over or left; 4003: channel deleted), which `gone(code)` handles.
  const watch = (key, label, relay, url, token, still, gone, onMessage) => {
    const conn = { stopped: false, ws: null };
    const id = Symbol(key);
    const l = links.get(relay) || links.set(relay, { open: 0, up: null, since: 0 }).get(relay);
    const mark = (up) => { if (l.up !== up) { l.up = up; l.since = Date.now(); saveLinks(); } };
    conn.opened = () => { l.open++; mark(true); };
    (async () => {
      for (let backoff = 1000; !conn.stopped; backoff = Math.min(backoff * 2, 30000)) {
        if (!still()) break;
        const outcome = await connect(url, token, label, onMessage, conn);
        if (outcome.wasOpen) l.open--;
        else if (![4001, 4002, 4003].includes(outcome.code) && !conn.stopped && !l.open) mark(false);
        if (conn.stopped) break;
        if (outcome.code === 4001 || outcome.code === 4003) { gone(outcome.code); break; }
        if (outcome.wasOpen) backoff = 1000;
        await sleep(outcome.code === 4002 ? 5000 : backoff);
      }
      if (watchers.get(key)?.id === id) watchers.delete(key);
    })().catch(() => { if (watchers.get(key)?.id === id) watchers.delete(key); });
    return { id, stop: () => { conn.stopped = true; try { conn.ws?.close(1000); } catch {} } };
  };

  // One connection per binding: a binding that changes (taken over by name, renamed, joined again) is a new binding.
  const channelWatcher = (sid, channel, key, b) =>
    watch(key, { channel, handle: b.handle, session: sid }, b.relay, `${b.relay.replace(/^http/, "ws")}/c/${channel}/listen?v=${VERSION}`, b.token,
      () => loadSession(sid)?.bindings?.[channel]?.token === b.token,
      (code) => {
        const s = loadSession(sid);
        if (s?.bindings[channel]?.token === b.token) { delete s.bindings[channel]; saveSession(sid, s); }
        mail.dropChannel(sid, channel);
        if (code === 4003) logEvent({ ev: "channel_deleted", channel, to: { session: sid, handle: b.handle } });
      },
      (msg) => {
        if (msg.type !== "msg") return;
        if (mail.store(sid, msgItem(bindingApi(b, channel), msg))) scheduleWake(sid);
      });

  const roomWatcher = (sid, m, key) =>
    watch(key, { channel: m.channel, room: m.room, handle: m.member, session: sid }, m.relay, `${m.relay.replace(/^http/, "ws")}/c/${m.channel}/room-listen`, m.token,
      () => loadRooms(sid).memberships.some((x) => roomKey(x) === roomKey(m)),
      () => dropMembership((x) => roomKey(x) === roomKey(m), sid),
      (n) => {
        if (n.type !== "room-wake") return;
        // A call replaces older calls of the same room that were not handed over yet.
        for (const it of mail.pending(sid)) if (it.kind === "room" && it.channel === m.channel && it.room === m.room && it.seq < n.seq) mail.drop(sid, it);
        if (mail.store(sid, { kind: "room", channel: m.channel, room: m.room, member: m.member, seq: n.seq, epoch: n.epoch })) scheduleWake(sid);
      });

  // What the hooks left for the daemon: read messages to ack, a person typing, a turn that ended.
  const housekeeping = async (sid, s) => {
    for (const [channel, ids] of Object.entries(mail.acks(sid))) {
      const b = s.bindings[channel];
      if (!b) { mail.clearAcks(sid, channel, ids); continue; }
      const res = await api(bindingApi(b, channel), "POST", "ack", { ids }, 5000).catch(() => null);
      if (res && (res.status === 200 || res.status === 401)) {
        const from = mail.ackSenders(sid, channel, ids);
        mail.clearAcks(sid, channel, ids);
        if (res.status === 200) logEvent({ ev: "read", channel, ids, from, to: { session: sid, handle: b.handle } });
      }
    }
    const human = mail.marked(sid, "human");
    if (human > (seen.get(`${sid}:human`) || 0)) {
      seen.set(`${sid}:human`, human);
      await Promise.all([
        ...bindingsOf(s).map((b) => api(b, "POST", "human", {}, 5000).catch(() => {})),
        ...loadRooms(sid).memberships.map((m) => roomApi(m, "POST", "room-human", {}, 5000).catch(() => {})),
      ]);
    }
    const turn = mail.marked(sid, "turn");
    if (turn > (seen.get(`${sid}:turn`) || 0)) {
      seen.set(`${sid}:turn`, turn);
      if (await syncFromRelay(sid, s)) scheduleWake(sid, 0);
    }
  };

  // At start, markers from before count as handled.
  for (const sid of mail.sessionsWithMail()) for (const w of ["turn", "human"]) seen.set(`${sid}:${w}`, mail.marked(sid, w));

  let tidied = 0, checked = 0, sentAt = 0;
  for (;;) {
    if (readJson(DAEMON, null)?.pid !== process.pid) break;
    if (Date.now() - tidied > T.TIDY_MS) {
      tidied = Date.now();
      await require("./tidy").tidyOwn().catch(() => {});
      for (const sid of mail.sessionsWithMail()) { try { mail.prune(sid); } catch {} }
    }
    if (Date.now() - sentAt > T.SENT_POLL_MS) {
      sentAt = Date.now();
      await followSent().catch(() => {});
    }
    if (Date.now() - checked > T.UPDATE_CHECK_MS) {
      checked = Date.now();
      require("./install").checkLatest().catch(() => {});
    }
    const want = new Map();
    const hosts = new Map();
    const sessions = allSessions();
    for (const [sid, s] of sessions) {
      await housekeeping(sid, s).catch(() => {});
      if (!Object.keys(s.bindings).length && !loadRooms(sid).memberships.length) continue;
      if (s.host !== "codex" && !(s.host === "openclaw" && s.openclaw) && !s.inbox?.socket && !respawnable(s)) continue;
      hosts.set(sid, s);
      if (!(await reachable(sid, s))) continue;
      for (const [channel, b] of Object.entries(s.bindings)) {
        const key = `c:${sid}:${channel}:${crypto.createHash("sha256").update(`${b.relay} ${b.token}`).digest("hex").slice(0, 12)}`;
        want.set(key, () => channelWatcher(sid, channel, key, b));
      }
      follow(sid, s);
      // Items that arrived while the session could not be woken, and items an interrupted turn had.
      const done = woken.get(sid);
      if (mail.pending(sid).some((it) => it.kind !== "notice" && !done?.has(it.name)) || staleHand(sid).some((it) => !done?.has(`hand:${it.name}`))) scheduleWake(sid);
    }
    for (const m of allMemberships()) {
      const s = hosts.get(m.session);
      if (!s || !(await reachable(m.session, s))) continue;
      const key = `r:${m.session}:${roomKey(m)}:${m.relay}`;
      want.set(key, () => roomWatcher(m.session, m, key));
    }
    for (const [key, w] of watchers) if (!want.has(key)) { w.stop(); watchers.delete(key); }
    for (const [key, start] of want) if (!watchers.has(key)) watchers.set(key, start());
    await sleep(T.SCAN_MS);
  }
  for (const w of watchers.values()) w.stop();
  process.exit(0);
}

module.exports = { ensureDaemon, runDaemon, running, unreachable, syncFromRelay, msgItem, DAEMON };
