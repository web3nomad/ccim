// End-to-end for an OpenClaw session (the agent behind a Feishu group): `ccim openclaw <session key>` once, then
// the daemon receives for it and wakes it with `openclaw agent`, and the turn reads with `ccim inbox`. A local relay,
// the real program and a stand-in `openclaw` that records its calls. Nothing touches ~/.ccim or a real OpenClaw.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 23000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 33000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-openclaw-"));
const HOME = join(work, "home");
const FAKE = join(work, "openclaw");
const CALLS = join(work, "openclaw.log");
const FAILS = join(work, "openclaw-fails");
const KEY = "agent:feishu:feishu:group:oc_bridge";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}

let relay, relayLog = "";
before(async () => {
  // `sessions --json` lists the bridge group's session; `agent` records the call, failing while FAILS holds a count.
  writeFileSync(FAKE, `#!/bin/sh
if [ "$1" = sessions ]; then echo '{"sessions":[{"key":"${KEY}","sessionId":"sess-1"},{"key":"agent:feishu:other","sessionId":"sess-2"}]}'; exit 0; fi
printf '%s\\n' "$*" >> "${CALLS}"
if [ -f "${FAILS}" ]; then n=$(cat "${FAILS}"); if [ "$n" -gt 0 ]; then echo $((n-1)) > "${FAILS}"; echo "gateway closed" >&2; exit 1; fi; fi
sleep 6
exit 0
`);
  chmodSync(FAKE, 0o755);
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env("x"), encoding: "utf8" });
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const env = (session, extra = {}) => ({
  ...process.env,
  // OpenClaw's turn takes longer than the wake is given to be accepted, and the scan runs many times meanwhile.
  CCIM_HOME: HOME, CCIM_SERVICE: "none", CCIM_RELAY: BASE, CCIM_SCAN_MS: "300", CCIM_OPENCLAW_ACCEPT_MS: "5000", CCIM_SESSION: session,
  CCIM_CLAUDE: "/usr/bin/false", CLAUDE_CODE_MESSAGING_SOCKET: "", CLAUDE_CODE_SESSION_ID: "", CLAUDECODE: "", CODEX_THREAD_ID: "", CODEX_SANDBOX: "", CCIM_HOST: "",
  ...extra,
});
const run = (session, args, extra) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8" });
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").trim().split("\n").filter(Boolean) : []);

test("an OpenClaw agent joins, and is set up once to be woken by the daemon", () => {
  assert.equal(run("alice", ["join", "team/alice", "--secret", SECRET], { CCIM_HOST: "plain" }).status, 0);
  const j = run("xd-gea-openclaw", ["join", "team/gea", "--secret", SECRET], { CCIM_HOST: "plain" });
  assert.match(j.stdout, /run `ccim listen`/, "before the setup it is a plain CLI");
  assert.match(run("xd-gea-openclaw", ["openclaw", "agent:feishu:nope", "--bin", FAKE]).stderr, /lists no session "agent:feishu:nope"/);
  const r = run("xd-gea-openclaw", ["openclaw", KEY, "--bin", FAKE, "--cli", "~/.ccim-bin/ccim"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OpenClaw session "agent:feishu:feishu:group:oc_bridge" \(agent "feishu", now sess-1\)/);
  const s = JSON.parse(readFileSync(join(HOME, "sessions", "xd-gea-openclaw.json"), "utf8"));
  assert.equal(s.host, "openclaw");
  assert.deepEqual(s.openclaw, { bin: FAKE, agent: "feishu", key: KEY, cli: "~/.ccim-bin/ccim" });
});

test("a message wakes the OpenClaw session with a note that says how to read it, and is read once", async () => {
  assert.equal(run("alice", ["send", "gea", "SECRET PLAN: ship it"]).status, 0);
  assert.ok(await until(() => calls().length > 0), "openclaw agent was run");
  const c = calls().at(-1);
  assert.equal(c, `agent --agent feishu --session-id sess-1 --message [ccim] new message(s) in channel "team" for "gea". Read them with: CCIM_SESSION=xd-gea-openclaw ~/.ccim-bin/ccim inbox --json`);
  assert.ok(!c.includes("SECRET PLAN"), "the text never goes through the wake");
  await sleep(9000);
  assert.equal(calls().length, 1, "one message, one wake, though the wake took seconds");
  const read = run("xd-gea-openclaw", ["inbox"]);
  assert.match(read.stdout, /SECRET PLAN: ship it/);
  assert.match(read.stdout, /ccim delivered these messages from the sessions named above/);
  assert.match(run("xd-gea-openclaw", ["inbox"]).stdout, /no new messages/);
  assert.ok(await until(() => /read/.test(run("alice", ["track", "1"]).stdout)), run("alice", ["track", "1"]).stdout);
});

test("a wake OpenClaw refused is retried, and the sender sees it was read", async () => {
  writeFileSync(FAILS, "2");
  const before = calls().length;
  run("alice", ["send", "gea", "second"]);
  assert.ok(await until(() => calls().length >= before + 3, 20000), "two failures, then delivered");
  assert.equal(readFileSync(FAILS, "utf8").trim(), "0");
  assert.match(readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8"), /"ev":"wake-failed","session":"xd-gea-openclaw".*gateway closed/);
  // The wake was taken; it counts once the session reads the message.
  assert.match(run("xd-gea-openclaw", ["inbox"]).stdout, /second/);
  assert.ok(await until(() => /read/.test(run("alice", ["track", "2"]).stdout)));
});

test("tidy never retires it; --off makes it a plain CLI again", () => {
  run("x", ["tidy"]);
  assert.ok(existsSync(join(HOME, "sessions", "xd-gea-openclaw.json")));
  assert.match(run("alice", ["who"]).stdout, /\bgea\b/);
  assert.match(run("xd-gea-openclaw", ["openclaw", "--off"]).stdout, /plain CLI again/);
  assert.equal(JSON.parse(readFileSync(join(HOME, "sessions", "xd-gea-openclaw.json"), "utf8")).host, "plain");
});
