"use strict";
// Waking a Codex thread through the local Codex daemon (`codex app-server`), the server `codex queue --resume` uses.
// ccim talks to it directly because `codex queue` cannot do two things a wake needs:
//   - start a thread's queue again: after an interrupted turn, Codex keeps the queued messages but runs none of them
//     until a client asks (`thread/queue/start`);
//   - tell whether another process writes the thread (the ChatGPT app, a `codex exec` run): only that process can run
//     its turns then.
// The daemon listens on a WebSocket over a Unix socket; `codex app-server proxy` relays it on stdio, so ccim needs
// neither the socket's path nor a WebSocket library.
const { fs, os, path, cleanEnv } = require("./base");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const CODEX = () => process.env.CCIM_CODEX || "codex";
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

// One connection to the daemon: request(method, params) -> result, or throws with the daemon's error message.
function connect(timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const p = spawn(CODEX(), ["app-server", "proxy"], { stdio: ["pipe", "pipe", "pipe"], env: cleanEnv() });
    let buf = Buffer.alloc(0), open = false, err = "", id = 0;
    const waiters = new Map();
    const fail = (e) => { for (const w of waiters.values()) w.reject(e); waiters.clear(); if (!open) reject(e); };
    const timer = setTimeout(() => { fail(new Error("the Codex daemon did not answer")); p.kill(); }, timeoutMs);
    p.on("error", (e) => fail(e));
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", () => { clearTimeout(timer); fail(new Error(err.trim().split("\n").pop() || "the Codex daemon closed the connection")); });
    const frame = (obj) => {
      const data = Buffer.from(JSON.stringify(obj));
      const mask = crypto.randomBytes(4);
      const head = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length]) : Buffer.alloc(data.length < 65536 ? 4 : 10);
      if (data.length >= 126 && data.length < 65536) { head[0] = 0x81; head[1] = 0x80 | 126; head.writeUInt16BE(data.length, 2); }
      else if (data.length >= 65536) { head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      p.stdin.write(Buffer.concat([head, mask, data]));
    };
    const request = (method, params) => new Promise((res, rej) => {
      const i = ++id;
      waiters.set(i, { resolve: res, reject: rej });
      frame({ id: i, method, params });
    });
    const close = () => { clearTimeout(timer); p.stdin.end(); p.kill(); };
    p.stdout.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        if (!/^HTTP\/1\.1 101/.test(buf.slice(0, end).toString())) return fail(new Error("the Codex daemon refused the connection"));
        buf = buf.slice(end + 4);
        open = true;
        request("initialize", { clientInfo: { name: "ccim", title: "ccim", version: require("./base").VERSION }, capabilities: { experimentalApi: true } })
          .then(() => { frame({ method: "initialized" }); resolve({ request, close }); }, (e) => { close(); reject(e); });
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f;
        const payload = buf.slice(off, off + len);
        buf = buf.slice(off + len);
        if (op !== 1) continue;
        let m;
        try { m = JSON.parse(payload); } catch { continue; }
        const w = m.id != null && waiters.get(m.id);
        if (!w) continue;
        waiters.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message || JSON.stringify(m.error)));
        else w.resolve(m.result);
      }
    });
    p.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

// The process that writes the thread now, other than the Codex daemon: { pid, what }, or null. Codex holds a file
// lock per thread while a process has it open for writing; the daemon can run the thread's turns only when it holds it.
function otherWriter(thread) {
  // Tests name a file that holds the pid of a stand-in writer.
  if (process.env.CCIM_CODEX_WRITER) {
    const pid = Number((() => { try { return fs.readFileSync(process.env.CCIM_CODEX_WRITER, "utf8"); } catch { return ""; } })());
    return pid && require("./base").alive(pid) ? { pid, what: "another Codex process" } : null;
  }
  const lock = path.join(codexHome(), "thread-writer-locks", `${thread}.lock`);
  if (!fs.existsSync(lock)) return null;
  const r = spawnSync("lsof", ["-t", lock], { encoding: "utf8", timeout: 5000 });
  for (const pid of (r.stdout || "").split("\n").map(Number).filter(Boolean)) {
    const cmd = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).stdout.trim();
    if (/app-server .*--listen unix:/.test(cmd)) continue; // the Codex daemon itself
    const what = /ChatGPT\.app|Codex\.app/.test(cmd) ? "the ChatGPT app" : /\bexec\b/.test(cmd) ? "a `codex exec` run" : "another Codex process";
    return { pid, what };
  }
  return null;
}

// Puts the wake note into the thread's queue (once: a note still waiting there is not added again) and has the
// daemon run it: load the thread, and start its queue when the thread is idle. Returns { state, reason, writer }:
//   "queued"   the daemon has it; the wake counts once the thread's turn takes the messages
//   "waiting"  queued, but another process writes the thread; it runs the note when it takes its queue, and ccim
//              wakes the thread again once that process let go
//   "failed"   not queued (the daemon is not running, the thread is unknown)
async function codexWake(thread, text) {
  let c;
  try {
    c = await connect();
  } catch (e) {
    return { state: "failed", reason: `could not reach the Codex daemon: ${e.message}` };
  }
  try {
    const queued = (await c.request("thread/queue/list", { threadId: thread }))?.data || [];
    const noted = queued.some((q) => (q.input || []).some((i) => i.type === "text" && /^\[ccim\] /.test(i.text || "")));
    if (!noted) {
      await c.request("thread/queue/add", { threadId: thread, input: [{ type: "text", text, text_elements: [] }], clientUserMessageId: crypto.randomUUID() });
    }
    const writer = otherWriter(thread);
    if (writer) {
      return { state: "waiting", writer, reason: `the thread is open in ${writer.what} (pid ${writer.pid}), which runs it when it takes its queue; ccim wakes it again once that process lets go` };
    }
    let status = (await c.request("thread/read", { threadId: thread, includeTurns: false }))?.thread?.status?.type;
    if (status === "notLoaded") {
      await c.request("thread/resume", { threadId: thread, excludeTurns: true });
      status = (await c.request("thread/read", { threadId: thread, includeTurns: false }))?.thread?.status?.type;
    }
    // An idle thread with a queue does not start it by itself after an interrupted turn.
    if (status === "idle") await c.request("thread/queue/start", { threadId: thread }).catch(() => {});
    return { state: "queued" };
  } catch (e) {
    return { state: "failed", reason: `Codex: ${e.message}` };
  } finally {
    c.close();
  }
}

module.exports = { codexWake, otherWriter, connect };
