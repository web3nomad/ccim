// The relay address lives in one place: `relay` in ~/.ccim/config.json. Records of channels on that relay store no
// address, an invite carrying another address of the same relay is recognised as the same relay (the relay says
// which it is at /c/_relay), older homes are converted once, and a relay the daemon cannot reach is reported.
// A local relay reached at two addresses (localhost and 127.0.0.1) and the real program; nothing touches ~/.ccim.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 25000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 35000 + Math.floor(Math.random() * 1000);
const A = `http://localhost:${PORT}`; // one address of the relay
const B = `http://127.0.0.1:${PORT}`; // another address of the same relay
const DEAD = "http://127.0.0.1:9"; // nothing answers here
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-relayaddr-"));
const ONE = join(work, "one"); // a machine that reaches the relay at A
const TWO = join(work, "two"); // a machine that reaches it at B
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}
const json = (f) => JSON.parse(readFileSync(f, "utf8"));
const setRelay = (home, relay) => { mkdirSync(home, { recursive: true }); let c = {}; try { c = json(join(home, "config.json")); } catch {} writeFileSync(join(home, "config.json"), JSON.stringify({ ...c, relay })); };

let relay, relayLog = "";
before(async () => {
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
  setRelay(ONE, A);
  setRelay(TWO, B);
});

after(() => {
  for (const home of [ONE, TWO]) spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env(home, "x"), encoding: "utf8" });
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

// No CCIM_RELAY: each machine uses the address in its own config.json.
const env = (home, session, extra = {}) => ({
  ...process.env,
  CCIM_HOME: home, CCIM_SERVICE: "none", CCIM_RELAY: "", CCIM_SCAN_MS: "300", CCIM_RETRY_MS: "500,500,500", CCIM_SESSION: session, CCIM_HOST: "plain",
  CLAUDE_CODE_MESSAGING_SOCKET: "", CLAUDE_CODE_MESSAGING_TOKEN: "", CLAUDE_CODE_SESSION_ID: "", CLAUDECODE: "", CODEX_THREAD_ID: "", CODEX_SANDBOX: "",
  ...extra,
});
const run = (home, session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(home, session, extra), encoding: "utf8", input });
const record = (home, session) => json(join(home, "sessions", `${session}.json`));

test("the relay answers which relay it is, the same at every address", async () => {
  const [a, b] = await Promise.all([A, B].map((r) => fetch(`${r}/c/_relay`).then((x) => x.json())));
  assert.ok(a.id && a.id.length > 16);
  assert.equal(a.id, b.id);
});

test("records of channels on this machine's relay store no address; changing config.json moves them", () => {
  const j = run(ONE, "alice", ["join", "team/alice", "--secret", SECRET]);
  assert.equal(j.status, 0, j.stderr);
  assert.equal(record(ONE, "alice").bindings.team.relay, undefined);
  assert.equal(json(join(ONE, "config.json")).channels.team.relay, undefined);
  assert.equal(json(join(ONE, "config.json")).relay, A, "join leaves the machine's relay address alone");
  setRelay(ONE, B);
  assert.match(run(ONE, "alice", ["status"]).stdout, new RegExp(`via ${B.replace(/[.]/g, "\\.")}`));
  setRelay(ONE, A);
});

test("an invite with another address of the same relay joins as this machine's relay", () => {
  const inv = run(ONE, "alice", ["invite", "--as", "bob"]);
  assert.equal(inv.status, 0, inv.stderr);
  const blob = inv.stdout.match(/ccim join (\S+)/)[1];
  assert.equal(JSON.parse(Buffer.from(blob, "base64url").toString()).r, A);
  const j = run(TWO, "bob", ["join", blob]);
  assert.equal(j.status, 0, j.stderr);
  assert.equal(record(TWO, "bob").bindings.team.relay, undefined, "same relay: no address stored");
  assert.equal(json(join(TWO, "config.json")).channels.team.relay, undefined);
  assert.equal(json(join(TWO, "config.json")).relay, B);
  assert.equal(run(ONE, "alice", ["send", "bob", "hello over B"]).status, 0);
  assert.match(run(TWO, "bob", ["inbox"]).stdout, /hello over B/);
});

test("a channel on another relay keeps that relay's address", () => {
  // DEAD answers nothing, so it cannot be this machine's relay.
  const j = run(TWO, "carol", ["join", "far/carol", "--secret", SECRET, "--relay", DEAD]);
  assert.notEqual(j.status, 0, "nothing answers there");
  assert.equal(json(join(TWO, "config.json")).relay, B, "a join elsewhere never changes the machine's relay");
});

test("a home of layout 4 drops the address copies of its own relay, once", () => {
  const OLD = join(work, "old");
  mkdirSync(join(OLD, "sessions"), { recursive: true });
  mkdirSync(join(OLD, "rooms"), { recursive: true });
  writeFileSync(join(OLD, "config.json"), JSON.stringify({ relay: A, channels: { team: { secret: SECRET } } }));
  writeFileSync(join(OLD, "state.json"), JSON.stringify({ layout: 4 }));
  writeFileSync(join(OLD, "sessions", "dan.json"), JSON.stringify({ v: 3, host: "plain", seenAt: Date.now(), bindings: { team: { relay: B, handle: "dan", token: "t1" }, far: { relay: DEAD, handle: "dan", token: "t2" } } }));
  writeFileSync(join(OLD, "rooms", "dan.json"), JSON.stringify({ memberships: [{ relay: A, channel: "team", room: "r1", member: "dan", kind: "channel", token: "t3" }] }));
  const s = run(OLD, "dan", ["setup", "--here", "--quiet"], { CCIM_SERVICE: "none" });
  assert.equal(s.status, 0, s.stderr);
  const rec = record(OLD, "dan");
  assert.equal(rec.bindings.team.relay, undefined, "another address of the same relay: dropped");
  assert.equal(rec.bindings.far.relay, DEAD, "another relay: kept");
  assert.equal(json(join(OLD, "rooms", "dan.json")).memberships[0].relay, undefined);
  assert.equal(json(join(OLD, "state.json")).layout, 5);
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env(OLD, "x"), encoding: "utf8" });
});

test("a relay the daemon cannot reach is reported by doctor and at session start", async () => {
  // A Codex thread with a channel on a relay nothing answers at.
  const T = "01a28eff-3b2e-7d22-877f-0000000000dd";
  writeFileSync(join(ONE, "sessions", `${T}.json`), JSON.stringify({ v: 3, host: "codex", seenAt: Date.now(), bindings: { far: { relay: DEAD, handle: "erin", token: "t" } } }));
  assert.equal(run(ONE, "x", ["daemon", "start"]).status, 0);
  const down = () => { try { return json(join(ONE, "relays.json")).relays?.[DEAD]?.up === false; } catch { return false; } };
  assert.ok(await until(down), "the daemon records that it cannot reach it");
  const doc = run(ONE, "x", ["doctor"]);
  assert.match(doc.stdout, new RegExp(`!!  relay ${DEAD.replace(/[.]/g, "\\.")}: the daemon cannot reach it since`));
  // A Claude Code session with a channel starts: its start line says so too.
  const C = "c0c0c0c0-0000-4000-8000-0000000000cc";
  writeFileSync(join(ONE, "sessions", `${C}.json`), JSON.stringify({ v: 3, host: "claude", kind: "terminal", seenAt: Date.now(), bindings: { team: record(ONE, "alice").bindings.team } }));
  const h = run(ONE, C, ["hook", "start", "--client", "claude"], { CCIM_HOST: "claude" }, JSON.stringify({ session_id: C }));
  assert.match(h.stdout, new RegExp(`ccim cannot reach relay ${DEAD.replace(/[.]/g, "\\.")} since`));
  // The relay it does reach is not reported.
  assert.ok(!h.stdout.includes(`relay ${A} since`));
});
