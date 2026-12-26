// End-to-end for a stopped Claude Code background session: the daemon keeps receiving for it, and a message restarts
// it in place (`claude respawn <id>`: same session id, never a copy) and wakes it once it is up. A local relay, the
// real program and a stand-in `claude` whose respawn starts a fake inbox and runs the real start hook, as Claude Code
// does. Nothing touches ~/.ccim, ~/.claude or a real Claude Code.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 24000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 34000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-respawn-"));
const HOME = join(work, "home");
const FAKE = join(work, "claude");
const AGENTS = join(work, "agents.json");
const RESPAWNS = join(work, "respawns.log");
const POSTS = join(work, "posts.log");
const CAROL = "c0c0c0c0-0000-4000-8000-000000000001"; // stopped, listed: restarted on a message
const DAVE = "d0d0d0d0-0000-4000-8000-000000000002"; // removed (not listed): never restarted
const ERIN = "e0e0e0e0-0000-4000-8000-000000000003"; // listed, but idle for longer than IDLE_MS
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}
const lines = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []);
const agents = () => JSON.parse(readFileSync(AGENTS, "utf8"));

let relay, relayLog = "";
before(async () => {
  // The stand-in inbox: records what is posted to it, like Claude Code's inbox socket.
  writeFileSync(join(work, "inbox.js"), `
const fs = require("fs");
const [sock, log] = process.argv.slice(2);
require("net").createServer((c) => { let b = ""; c.on("data", (d) => (b += d)); c.on("end", () => b.trim() && fs.appendFileSync(log, JSON.stringify(b.trim().split("\\n").map((l) => JSON.parse(l)).at(-1).message.content) + "\\n")); }).listen(sock);
`);
  // \`agents --json --all\` prints AGENTS; \`respawn <id>\` starts an inbox, marks the session running, and runs the
  // real start hook with the new inbox, as a restarted Claude Code session does.
  writeFileSync(FAKE, `#!${process.execPath}
const fs = require("fs"), { spawn, spawnSync } = require("child_process");
const [cmd, id] = process.argv.slice(2);
if (cmd === "agents") { process.stdout.write(fs.readFileSync(${JSON.stringify(AGENTS)}, "utf8")); process.exit(0); }
if (cmd !== "respawn") process.exit(1);
fs.appendFileSync(${JSON.stringify(RESPAWNS)}, id + "\\n");
const list = JSON.parse(fs.readFileSync(${JSON.stringify(AGENTS)}, "utf8"));
const a = list.find((x) => x.id === id);
if (!a) { console.error("no background session " + id); process.exit(1); }
const sock = ${JSON.stringify(work)} + "/" + id + "-" + list.length + Date.now() % 1000 + ".sock";
const srv = spawn(process.execPath, [${JSON.stringify(join(work, "inbox.js"))}, sock, ${JSON.stringify(POSTS)}], { detached: true, stdio: "ignore" });
srv.unref();
a.pid = srv.pid;
fs.writeFileSync(${JSON.stringify(AGENTS)}, JSON.stringify(list));
for (let i = 0; i < 50 && !fs.existsSync(sock); i++) spawnSync("sleep", ["0.1"]);
spawnSync(process.execPath, [${JSON.stringify(CLI)}, "hook", "start", "--client", "claude"], { input: JSON.stringify({ session_id: a.sessionId }), env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: "uds:" + sock, CLAUDE_CODE_MESSAGING_TOKEN: "tok-" + id } });
console.log("restarted " + id);
`);
  chmodSync(FAKE, 0o755);
  writeFileSync(AGENTS, JSON.stringify([
    { id: "c0c0c0c0", sessionId: CAROL, kind: "background", name: "carol", state: "stopped" },
    { id: "e0e0e0e0", sessionId: ERIN, kind: "background", name: "erin", state: "done" },
  ]));
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env("x"), encoding: "utf8" });
  for (const a of agents()) if (a.pid) try { process.kill(a.pid); } catch {}
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const env = (session, extra = {}) => ({
  ...process.env,
  CCIM_HOME: HOME, CCIM_SERVICE: "none", CCIM_RELAY: BASE, CCIM_SCAN_MS: "300", CCIM_TIDY_MS: "500", CCIM_RESPAWN_MS: "15000",
  CCIM_RETRY_MS: "500,500,500", CCIM_SESSION: session, CCIM_HOST: "claude", CCIM_CLAUDE: FAKE,
  CLAUDE_CODE_MESSAGING_SOCKET: "", CLAUDE_CODE_MESSAGING_TOKEN: "", CLAUDE_CODE_SESSION_ID: "", CLAUDECODE: "", CODEX_THREAD_ID: "", CODEX_SANDBOX: "",
  ...extra,
});
const run = (session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8", input });
const hook = (session, event, body = {}, extra) => run(session, ["hook", event, "--client", "claude"], extra, JSON.stringify({ session_id: session, ...body }));
const pending = (session) => { try { return readdirSync(join(HOME, "mail", session, "new")).length; } catch { return 0; } };
const sessionFile = (session) => join(HOME, "sessions", `${session}.json`);

// A Claude Code session starts (its start hook records it and what Claude Code says it is), joins while it runs,
// then stops: its end hook clears the inbox.
async function joinThenStop(session, handle) {
  const sock = join(work, `${handle}-first.sock`);
  const srv = createServer(() => {}).listen(sock);
  await new Promise((r) => srv.on("listening", r));
  const inbox = { CLAUDE_CODE_MESSAGING_SOCKET: `uds:${sock}`, CLAUDE_CODE_MESSAGING_TOKEN: "t" };
  assert.equal(hook(session, "start", {}, inbox).status, 0);
  const j = run(session, ["join", `team/${handle}`, "--secret", SECRET], inbox);
  assert.equal(j.status, 0, j.stderr);
  await new Promise((r) => srv.close(r));
  assert.equal(hook(session, "end").status, 0);
  assert.equal(JSON.parse(readFileSync(sessionFile(session), "utf8")).inbox, null);
}

test("background sessions join, then stop", async () => {
  assert.equal(run("bob", ["join", "team/bob", "--secret", SECRET], { CCIM_HOST: "plain" }).status, 0);
  await joinThenStop(CAROL, "carol");
  await joinThenStop(DAVE, "dave");
  await joinThenStop(ERIN, "erin");
  // Erin last did anything a month ago.
  const s = JSON.parse(readFileSync(sessionFile(ERIN), "utf8"));
  writeFileSync(sessionFile(ERIN), JSON.stringify({ ...s, seenAt: Date.now() - 30 * 86400000 }));
});

test("a message restarts a stopped background session in place, once, and wakes it", async () => {
  const sent = run("bob", ["send", "carol", "PLAN: ship on Friday"]);
  assert.equal(sent.status, 0, sent.stderr);
  assert.ok(await until(() => lines(POSTS).length === 1), `woken after the restart; respawns: ${lines(RESPAWNS)}`);
  assert.deepEqual(lines(RESPAWNS), ["c0c0c0c0"], "restarted once, by its own id");
  assert.match(JSON.parse(lines(POSTS)[0]), /^\[ccim\] new message\(s\) in channel "team" for "carol"/);
  assert.ok(!lines(POSTS)[0].includes("PLAN"), "the message text never goes through the inbox");
  // The same session, with the new inbox its start hook recorded.
  const s = JSON.parse(readFileSync(sessionFile(CAROL), "utf8"));
  assert.match(s.inbox.socket, /c0c0c0c0-/);
  assert.equal(s.bindings.team.handle, "carol");
  // The wake turn gets the message from the prompt hook.
  const p = hook(CAROL, "prompt", { prompt: JSON.parse(lines(POSTS)[0]) });
  assert.match(JSON.parse(p.stdout).hookSpecificOutput.additionalContext, /PLAN: ship on Friday/);
  assert.match(readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8"), /"ev":"respawn","session":"c0c0c0c0-/);
});

test("a session that is running again is woken there, never restarted", async () => {
  assert.equal(run("bob", ["send", "carol", "and one more"]).status, 0);
  assert.ok(await until(() => lines(POSTS).length === 2), "woken in the running session");
  await sleep(1500);
  assert.deepEqual(lines(RESPAWNS), ["c0c0c0c0"], "no second restart");
});

test("a terminal session that ended gives up its name; a long-idle background one is not restarted and its messages wait", async () => {
  // Dave is not a background session (Claude Code does not list him): his end hook ended him for good.
  assert.equal(JSON.parse(readFileSync(sessionFile(CAROL), "utf8")).kind, "background");
  assert.ok(await until(() => !existsSync(sessionFile(DAVE))), "dave's record and names are gone");
  assert.match(run("bob", ["send", "dave", "for dave"]).stderr, /no "dave" in channel "team"/);
  assert.equal(run("bob", ["send", "erin", "for erin"]).status, 0);
  await sleep(4000);
  assert.deepEqual(lines(RESPAWNS), ["c0c0c0c0"]);
  assert.equal(lines(POSTS).length, 2);
  assert.equal(pending(ERIN), 0, "not received here: it waits on the relay");
  // Erin opened again by a person: the message is there.
  const inbox = run(ERIN, ["inbox"]);
  assert.match(inbox.stdout, /for erin/);
});

test("when the restart fails, the wake is retried and the reason logged", async () => {
  // Carol stops again, and this time `claude respawn` refuses her id.
  const list = agents();
  const c = list.find((x) => x.sessionId === CAROL);
  try { process.kill(c.pid); } catch {}
  delete c.pid;
  writeFileSync(AGENTS, JSON.stringify(list));
  writeFileSync(FAKE, readFileSync(FAKE, "utf8").replace('const a = list.find((x) => x.id === id);', 'const a = id === "c0c0c0c0" ? null : list.find((x) => x.id === id);'));
  assert.equal(hook(CAROL, "end").status, 0);
  assert.equal(run("bob", ["send", "carol", "are you there"]).status, 0);
  assert.ok(await until(() => lines(RESPAWNS).length >= 3), `retried: ${lines(RESPAWNS)}`);
  assert.match(readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8"), /"ev":"wake-failed".*claude respawn failed: no background session c0c0c0c0/);
});

test("a background session removed from Claude Code gives up its names when a message comes", async () => {
  writeFileSync(AGENTS, JSON.stringify(agents().filter((x) => x.sessionId !== CAROL)));
  assert.equal(run("bob", ["send", "carol", "still there?"]).status, 0);
  assert.ok(await until(() => !existsSync(sessionFile(CAROL))), "carol's record is gone");
  assert.match(run("bob", ["send", "carol", "x"]).stderr, /no "carol" in channel "team"/);
});
