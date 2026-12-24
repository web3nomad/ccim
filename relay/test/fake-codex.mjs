// A stand-in `codex` for the tests. `codex app-server proxy` answers the calls ccim makes to the Codex daemon over a
// WebSocket on stdio (thread/queue/list, thread/queue/add, thread/read, thread/resume, thread/queue/start). Each
// queue/add is logged as `queue --resume --thread <id> --message <text>` (one line), each queue/start as
// `start <id>`. `codex exec` prints a thread.started event for `thread` and runs for 2 seconds.
//   fails: a file holding a count; while above 0, a call fails ("thread unavailable") and the count goes down.
//   mode:  a file; "fail" makes every call fail ("no such thread").
import { writeFileSync, chmodSync } from "node:fs";

export function writeFakeCodex(file, { log, fails = "", mode = "", thread = "" }) {
  writeFileSync(file, `#!${process.execPath}
const fs = require("fs"), crypto = require("crypto");
const LOG = ${JSON.stringify(log)}, FAILS = ${JSON.stringify(fails)}, MODE = ${JSON.stringify(mode)};
const args = process.argv.slice(2);
if (args[0] === "exec") {
  fs.appendFileSync(LOG, args.join(" ").replace(/\\n/g, " ") + "\\n");
  console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(thread)} }));
  setTimeout(() => {}, 2000);
  return;
}
if (args[0] !== "app-server" || args[1] !== "proxy") { fs.appendFileSync(LOG, args.join(" ") + "\\n"); return; }
const read = (f) => { try { return fs.readFileSync(f, "utf8").trim(); } catch { return ""; } };
const failing = () => {
  if (MODE && read(MODE) === "fail") return "no such thread";
  const n = FAILS ? Number(read(FAILS) || 0) : 0;
  if (n > 0) { fs.writeFileSync(FAILS, String(n - 1)); return "thread unavailable"; }
  return null;
};
let buf = Buffer.alloc(0), open = false;
const send = (obj) => {
  const data = Buffer.from(JSON.stringify(obj));
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
  process.stdout.write(Buffer.concat([head, data]));
};
const queues = {};
const handle = (m) => {
  if (m.id == null) return;
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  const t = m.params?.threadId;
  if (m.method === "thread/queue/list") {
    const why = failing();
    if (why) return send({ id: m.id, error: { code: -32600, message: why } });
    return send({ id: m.id, result: { data: [] } });
  }
  if (m.method === "thread/queue/add") {
    fs.appendFileSync(LOG, "queue --resume --thread " + t + " --message " + m.params.input[0].text.replace(/\\n/g, " ") + "\\n");
    return send({ id: m.id, result: { queuedSubmission: { id: crypto.randomUUID() } } });
  }
  if (m.method === "thread/read") return send({ id: m.id, result: { thread: { id: t, status: { type: queues[t] ? "idle" : "notLoaded" } } } });
  if (m.method === "thread/resume") { queues[t] = true; return send({ id: m.id, result: {} }); }
  if (m.method === "thread/queue/start") { fs.appendFileSync(LOG, "start " + t + "\\n"); return send({ id: m.id, result: {} }); }
  send({ id: m.id, error: { code: -32601, message: "unknown method" } });
};
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!open) {
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    buf = buf.slice(end + 4);
    open = true;
    process.stdout.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n");
  }
  for (;;) {
    if (buf.length < 2) return;
    let len = buf[1] & 0x7f, off = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    if (buf.length < off + 4 + len) return;
    const op = buf[0] & 0x0f;
    const mask = buf.slice(off, off + 4);
    const data = Buffer.from(buf.slice(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    buf = buf.slice(off + 4 + len);
    if (op === 8) process.exit(0);
    try { handle(JSON.parse(data)); } catch {}
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(file, 0o755);
}
