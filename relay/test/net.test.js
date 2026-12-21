// The daemon on a bad network: a connection attempt that hangs, and live connections cut without a close. A TCP
// proxy sits between ccim and a local relay and can hold new connections silently or cut every open one. The real
// plugin/bin/ccim, fake Claude Code inbox sockets. All channel secrets are generated here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 23000 + Math.floor(Math.random() * 1000);
const PROXY = PORT + 1000;
const INSPECTOR = 33000 + Math.floor(Math.random() * 1000);
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-net-"));
const HOME = join(work, "home");

let relay, relayLog = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The proxy runs in its own process: the CLI runs with spawnSync, which blocks this one. Its mode file says
// "forward" (pass through to the relay) or "hold" (accept and never answer); SIGUSR2 cuts every open connection.
const MODE = join(work, "proxy-mode");
const PROXY_JS = `
const net = require("net"), fs = require("fs");
const open = new Set();
net.createServer((client) => {
  open.add(client);
  client.on("close", () => open.delete(client));
  client.on("error", () => {});
  if (fs.readFileSync(${JSON.stringify(MODE)}, "utf8").trim() === "hold") return;
  const up = net.connect(${PORT}, "localhost");
  up.on("error", () => client.destroy());
  client.on("close", () => up.destroy());
  up.on("close", () => client.destroy());
  client.pipe(up).pipe(client);
}).listen(${PROXY}, () => console.log("proxy ready"));
process.on("SIGUSR2", () => { for (const c of open) c.destroy(); });
`;
let proxyProc;
const setMode = (m) => writeFileSync(MODE, m);
before(async () => {
  setMode("forward");
  proxyProc = spawn(process.execPath, ["-e", PROXY_JS], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => proxyProc.stdout.once("data", r));
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  for (const s of sockets) s.server.close();
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env("x"), encoding: "utf8" });
  proxyProc?.kill();
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const cutAll = () => proxyProc.kill("SIGUSR2");

const sockets = [];
function fakeInbox(name) {
  const path = join(work, `${name}.sock`);
  const box = { path, posts: [] };
  box.server = createServer((c) => {
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => buf.trim() && box.posts.push(buf.trim()));
  });
  box.server.listen(path);
  sockets.push(box);
  return box;
}

const base = {
  ...process.env,
  CCIM_HOME: HOME, CCIM_SERVICE: "none",
  CCIM_RELAY: `http://127.0.0.1:${PROXY}`,
  CCIM_SCAN_MS: "300",
  CCIM_CONNECT_MS: "1500",
  CCIM_CLAUDE: "/nonexistent",
  CCIM_CODEX_STATE: join(work, "no-codex-state.sqlite"),
  CLAUDE_CODE_MESSAGING_SOCKET: "",
  CLAUDE_CODE_MESSAGING_TOKEN: "",
  CLAUDE_CODE_SESSION_ID: "",
  CLAUDECODE: "",
  CODEX_THREAD_ID: "",
  CODEX_SANDBOX: "",
  CCIM_SPAWN: "",
};
const env = (session, extra = {}) => ({ ...base, CCIM_SESSION: session, CCIM_HOST: "claude", ...extra });
const run = (session, args, extra) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8" });
const hook = (session, event, extra) => spawnSync(process.execPath, [CLI, "hook", event, "--client", "claude"], { env: env(session, extra), encoding: "utf8", input: JSON.stringify({ session_id: session, cwd: work }) });
async function until(cond, ms = 15000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}
const online = (name) => new RegExp(`${name} online`).test(run("bob", ["who"]).stdout);

let alice, bob;
test("setup: alice and bob, both Claude Code sessions the daemon listens for", async () => {
  alice = fakeInbox("alice");
  bob = fakeInbox("bob");
  const aj = run("alice", ["join", "team/alice", "--secret", SECRET]);
  assert.equal(aj.status, 0, aj.stdout + aj.stderr);
  assert.equal(run("bob", ["join", "team/bob", "--secret", SECRET]).status, 0);
  hook("alice", "start", { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  hook("bob", "start", { CLAUDE_CODE_MESSAGING_SOCKET: bob.path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  assert.ok(await until(() => online("alice") && online("bob")), "both listened for");
});

test("a reconnect that hangs while connecting is given up and retried", async () => {
  setMode("hold");
  cutAll();
  await sleep(2500);
  assert.ok(!online("alice"), "the network is down");
  setMode("forward");
  assert.ok(await until(() => online("alice"), 20000), "back once the network is");
  const before = alice.posts.length;
  run("bob", ["send", "alice", "after the outage"]);
  assert.ok(await until(() => alice.posts.length > before), "woken");
  run("alice", ["inbox"]);
});

test("a room connection cut without a close reconnects, and room calls still wake", async () => {
  assert.equal(run("alice", ["room", "open", "plan"]).status, 0);
  const inv = run("alice", ["room", "invite", "plan", "--as", "rob"]).stdout.match(/ccim room join (\S+)/)[1];
  const carol = fakeInbox("carol");
  assert.equal(run("carol", ["room", "join", inv]).status, 0);
  hook("carol", "start", { CLAUDE_CODE_MESSAGING_SOCKET: carol.path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  await sleep(1500);
  cutAll();
  await sleep(2500);
  const before = carol.posts.length;
  assert.match(run("alice", ["room", "say", "plan", "--wake", "rob", "still there?"]).stdout, /woke rob/);
  assert.ok(await until(() => carol.posts.length > before), "woken in the room");
});
