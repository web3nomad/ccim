// End-to-end for installing ccim on a machine: the relay hands out the program, the plugin's launcher installs it
// on first use, `setup` points older Claude Code plugin copies at it, `ccim update` checks and reinstalls, and members
// show the version they run. A local relay and a temporary ccim home; nothing touches ~/.ccim, ~/.claude or launchd.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = join(RELAY_DIR, "..", "app");
const LAUNCHER = join(APP_DIR, "launcher.js");
const VERSION = JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8")).version;
const PORT = 22000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 32000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-install-"));
const HOME = join(work, "home");
const CLAUDE_DIR = join(work, "claude");
const OLD_COPY = join(CLAUDE_DIR, "plugins", "cache", "ccim", "ccim", "0.8.6", "bin", "ccim");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

let relay, relayLog = "";
before(async () => {
  mkdirSync(dirname(OLD_COPY), { recursive: true });
  writeFileSync(OLD_COPY, "#!/usr/bin/env node\n// the ccim of 0.8.6\n");
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  if (existsSync(join(HOME, "app", "current"))) spawnSync(process.execPath, [LAUNCHER, "daemon", "stop"], { env, encoding: "utf8" });
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const env = {
  ...process.env,
  CCIM_HOME: HOME, CCIM_SERVICE: "none", CCIM_RELAY: BASE, CCIM_CLAUDE_DIR: CLAUDE_DIR,
  CCIM_SESSION: "s1", CCIM_HOST: "plain",
  CLAUDE_CODE_MESSAGING_SOCKET: "", CLAUDE_CODE_SESSION_ID: "", CLAUDECODE: "", CODEX_THREAD_ID: "", CODEX_SANDBOX: "", CCIM_SPAWN: "", CCIM_APP: "",
};
const launch = (args, extra = {}, input) => spawnSync(process.execPath, [LAUNCHER, ...args], { env: { ...env, ...extra }, encoding: "utf8", input });

test("the relay hands out the program: a manifest with checksums, and each file", async () => {
  const m = await (await fetch(`${BASE}/c/_client/manifest.json`)).json();
  assert.equal(m.version, VERSION);
  assert.equal(m.entry, "ccim.js");
  const paths = m.files.map((f) => f.path);
  for (const p of ["ccim.js", "launcher.js", "package.json", "lib/daemon.js", "lib/install.js"]) assert.ok(paths.includes(p), p);
  for (const f of m.files.slice(0, 3)) {
    const text = await (await fetch(`${BASE}/c/_client/${m.version}/${f.path}`)).text();
    assert.equal(sha256(text), f.sha256, f.path);
    assert.equal(text, readFileSync(join(APP_DIR, f.path), "utf8"));
  }
  assert.equal((await fetch(`${BASE}/c/_client/0.0.1/ccim.js`)).status, 404, "only the version the relay carries");
  assert.equal((await fetch(`${BASE}/c/_client/${m.version}/../src/index.js`)).status, 404);
});

test("the launcher installs the program on first use and sets it up", () => {
  const r = launch(["version"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(VERSION.replace(/\./g, "\\.")));
  assert.equal(readlinkSync(join(HOME, "app", "current")), VERSION);
  assert.ok(existsSync(join(HOME, "app", VERSION, "lib", "daemon.js")));
  assert.equal(JSON.parse(readFileSync(join(HOME, "installed.json"), "utf8")).version, VERSION);
  assert.equal(readFileSync(OLD_COPY, "utf8"), readFileSync(LAUNCHER, "utf8"), "the older Claude Code plugin copy now runs the launcher");
  assert.equal(launch(["version"]).status, 0, "the second run uses the installed program");
});

test("a hook call of an older plugin copy says which client runs it", () => {
  const dir = join(work, ".codex", "plugins", "cache", "ccim", "ccim", "0.8.6", "bin");
  mkdirSync(dir, { recursive: true });
  copyFileSync(LAUNCHER, join(dir, "ccim"));
  const r = spawnSync(process.execPath, [join(dir, "ccim"), "hook", "prompt"], { env: { ...env, CCIM_HOST: "" }, encoding: "utf8", input: JSON.stringify({ session_id: "t-codex", prompt: "hi" }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(HOME, "hooks-seen.json"), "utf8"), /codex/);
});

test("ccim update: up to date, then --force reinstalls and sets up again", () => {
  const up = launch(["update"]);
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, new RegExp(`up to date: ${VERSION.replace(/\./g, "\\.")}`));
  assert.equal(JSON.parse(readFileSync(join(HOME, "latest.json"), "utf8")).version, VERSION);
  const forced = launch(["update", "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, new RegExp(`installed ${VERSION.replace(/\./g, "\\.")} \\(was ${VERSION.replace(/\./g, "\\.")}\\)`));
  assert.match(forced.stdout, /is set up/);
});

test("ccim doctor reports the installed program and what the relay offers", () => {
  const r = launch(["doctor"]);
  assert.match(r.stdout, new RegExp(VERSION.replace(/\./g, "\\.")));
  assert.match(r.stdout, /relay/i);
});

test("members show the ccim version they run", async () => {
  assert.equal(launch(["join", "team/alice", "--secret", SECRET]).status, 0);
  const bob = { CCIM_SESSION: "s2" };
  assert.equal(launch(["join", "team/bob", "--secret", SECRET], bob).status, 0);
  const listener = spawn(process.execPath, [LAUNCHER, "listen"], { env: { ...env, ...bob }, stdio: "ignore" });
  let who = "";
  for (let i = 0; i < 50 && !/bob online {2}ccim /.test(who); i++) { await sleep(200); who = launch(["who"]).stdout; }
  listener.kill();
  assert.match(who, new RegExp(`bob online  ccim ${VERSION.replace(/\./g, "\\.")}`));
});
