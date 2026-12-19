// Room retention with a 4-second period (ROOM_RETAIN_MS, test only): activity in one room must not keep another
// room's expired messages, idle rooms close on their own, and expired invites go. Real relay, real CLI.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "plugin", "bin", "ccim");
const PORT = 24600 + Math.floor(Math.random() * 300);
const INSPECTOR = 9820 + Math.floor(Math.random() * 70);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-retain-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let relay, relayLog = "";
before(async () => {
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--var", "ROOM_RETAIN_MS:4000", "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});
after(() => {
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const env = { ...process.env, CCIM_HOME: join(work, "home"), CCIM_SESSION: "a", CCIM_HOST: "claude", CCIM_RELAY: BASE, CLAUDE_CODE_MESSAGING_SOCKET: "", CODEX_THREAD_ID: "" };
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
const log = (room) => JSON.parse(run(["room", "log", `ret/${room}`, "--json"]).stdout || run(["room", "log", `ret/${room}`, "--json"]).stderr);

test("a busy room does not keep an idle room alive; expired messages and invites go", async () => {
  assert.equal(run(["join", "ret/a", "--secret", SECRET]).status, 0);
  assert.equal(run(["room", "open", "quiet"]).status, 0);
  assert.equal(run(["room", "say", "quiet", "old news"]).status, 0);
  const invite = run(["room", "invite", "quiet", "--as", "late"]).stdout.match(/ccim room join (\S+)/)[1];
  assert.equal(run(["room", "open", "busy"]).status, 0);
  // Keep the other room busy for longer than the retention period.
  for (let i = 0; i < 7; i++) {
    assert.equal(run(["room", "say", "busy", `tick ${i}`]).status, 0);
    await sleep(1000);
  }
  assert.equal(log("quiet").closed, true, "the idle room closed on time despite activity next door");
  const busy = log("busy");
  assert.equal(busy.closed, false);
  assert.ok(!busy.messages.some((m) => m.text === "tick 0"), "the busy room's own old messages expired");
  assert.ok(busy.gapBefore > 1, "and the gap is marked");
  const late = spawnSync(process.execPath, [CLI, "room", "join", invite], { env: { ...env, CCIM_SESSION: "late" }, encoding: "utf8" });
  assert.notEqual(late.status, 0, "an invite to a closed room does not work");
});
