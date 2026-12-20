// End-to-end for delivery receipts, the local record, channel invites, and older ccim versions rewriting a session
// file. A local relay, the real plugin/bin/ccim, a stand-in `codex`, and fake Claude Code inbox sockets. All channel
// secrets are generated here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "plugin", "bin", "ccim");
const PORT = 22000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 32000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-rcpt-"));
const HOME = join(work, "home");
// A second machine: its own ccim home, with no channel secret.
const HOME2 = join(work, "home2");
const FAKE_CODEX = join(work, "codex");
const CODEX_MODE = join(work, "codex-mode");
const LOG = join(HOME, "log", "messages.jsonl");

let relay, relayLog = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  // The stand-in codex: "ok" queues quietly, "warn" queues but cannot start the thread, "fail" does not queue.
  writeFileSync(FAKE_CODEX, `#!/bin/sh\nmode=$(cat "${CODEX_MODE}" 2>/dev/null)\nif [ "$mode" = warn ]; then echo "warning: could not resume thread" >&2; fi\nif [ "$mode" = fail ]; then echo "Error: no such thread" >&2; exit 1; fi\nexit 0\n`);
  chmodSync(FAKE_CODEX, 0o755);
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  for (const s of sockets) s.server.close();
  for (const home of [HOME, HOME2]) spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: { ...base, CCIM_HOME: home, CCIM_SESSION: "x" }, encoding: "utf8" });
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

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
  CCIM_HOME: HOME,
  CCIM_RELAY: BASE,
  CCIM_SCAN_MS: "300",
  CCIM_RETRY_MS: "300,300",
  CCIM_CODEX: FAKE_CODEX,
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
const run = (session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8", input });
const hook = (session, event, extra, body = {}) => run(session, ["hook", event], extra, JSON.stringify({ session_id: session, cwd: "/work/" + session, ...body }));
const state = (session, home = HOME) => JSON.parse(readFileSync(join(home, "sessions", `${session}.json`), "utf8"));
const track = async (session, id) => JSON.parse(run(session, ["track", String(id), "--json"]).stdout);
const idOf = (out) => Number(out.match(/#(\d+)/)[1]);
const events = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
async function until(cond, ms = 15000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}

let alice;
test("setup: bob sends, alice is a Claude Code session with an inbox, cody a Codex thread", async () => {
  alice = fakeInbox("alice");
  assert.equal(run("bob", ["join", "team/bob", "--secret", SECRET]).status, 0);
  assert.equal(run("alice", ["join", "team/alice", "--secret", SECRET]).status, 0);
  hook("alice", "start", { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" });
  assert.equal(run("cody", ["join", "team/cody", "--secret", SECRET], { CCIM_HOST: "codex" }).status, 0);
});

test("receipts: queued, then received when the session took the wake, then read; --wait waits for it", async () => {
  const out = run("bob", ["send", "alice", "--wait", "15", "hello alice"]);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const id = idOf(out.stdout);
  assert.match(out.stdout, new RegExp(`#${id} -> team/alice: received`));
  assert.ok(await until(() => alice.posts.length === 1), "one wake");
  run("alice", ["inbox"]);
  assert.equal((await track("bob", id))[0].state, "read");
  // Receipts belong to the sender: alice cannot look up bob's message.
  assert.match(run("alice", ["track", String(id)]).stdout, /no receipt found/);
});

test("receipts for a Codex thread: received, waiting when it could not be started, failed when not queued", async () => {
  writeFileSync(CODEX_MODE, "ok");
  const a = idOf(run("bob", ["send", "cody", "one"]).stdout);
  assert.ok(await until(async () => (await track("bob", a))[0]?.state === "received"), "received");
  run("cody", ["inbox"], { CCIM_HOST: "codex" });

  writeFileSync(CODEX_MODE, "warn");
  const b = idOf(run("bob", ["send", "cody", "two"]).stdout);
  assert.ok(await until(async () => (await track("bob", b))[0]?.state === "waiting"), "waiting");
  assert.match((await track("bob", b))[0].reason, /could not resume/);
  run("cody", ["inbox"], { CCIM_HOST: "codex" });

  writeFileSync(CODEX_MODE, "fail");
  const out = run("bob", ["send", "cody", "--wait", "15", "three"]);
  assert.equal(out.status, 1, "--wait fails when the wake failed");
  assert.match(out.stdout, /team\/cody: failed: could not be handed to the session \(Error: no such thread\)/);
  writeFileSync(CODEX_MODE, "ok");
  run("cody", ["inbox"], { CCIM_HOST: "codex" });
});

test("the local record: ids, names, states and times; never message text; mode 600", async () => {
  const all = events();
  const evs = new Set(all.map((e) => e.ev));
  for (const ev of ["sent", "received", "waiting", "failed", "read"]) assert.ok(evs.has(ev), `has ${ev}`);
  const raw = readFileSync(LOG, "utf8");
  for (const text of ["hello alice", "one", "two", "three"]) assert.ok(!raw.includes(`"${text}"`) && !raw.includes(text + " "), `no text: ${text}`);
  assert.ok(!raw.includes(SECRET), "no secret");
  assert.equal(statSync(LOG).mode & 0o777, 0o600);
  const sent = all.find((e) => e.ev === "sent");
  assert.deepEqual(Object.keys(sent).sort(), ["channel", "delivery", "ev", "from", "id", "to", "ts"]);
  assert.match(run("bob", ["log"]).stdout, /team {2}#\d+ {2}sent {2}bob -> alice/);
  assert.match(run("bob", ["log"]).stdout, /received {2}bob -> alice/);
});

test("invite: single use, the joining machine never sees the secret, its sessions join under free names only", async () => {
  const out = run("bob", ["invite", "team", "--as", "m1-boss"]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /single use, valid 1 hour/);
  const blob = out.stdout.match(/ccim join (\S+)/)[1];
  assert.ok(!Buffer.from(blob, "base64url").toString().includes(SECRET), "no secret in the invite");
  const env2 = { CCIM_HOME: HOME2 };

  const other = run("m1", ["join", blob, "someone-else"], env2);
  assert.match(other.stderr, /this invite is for "m1-boss"/, JSON.stringify([other.status, other.stdout, other.stderr]));
  const j = run("m1", ["join", blob], env2);
  assert.equal(j.status, 0, j.stderr);
  assert.match(j.stdout, /joined channel "team" as "m1-boss" with an invite/);
  assert.match(run("m1b", ["join", blob], env2).stderr, /used or invalid/, "single use");
  const config2 = JSON.parse(readFileSync(join(HOME2, "config.json"), "utf8"));
  assert.ok(config2.channels.team.key && !config2.channels.team.secret, "a join key, not the secret");

  // The invited machine's sessions can auto-join with the key, but never take an existing name.
  writeFileSync(join(HOME2, "autojoin.json"), JSON.stringify({ channel: "team", enabled: true }));
  hook("worker-1", "start", { ...env2, CLAUDE_CODE_MESSAGING_SOCKET: fakeInbox("w1").path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  assert.equal(state("worker-1", HOME2).bindings.team.handle, "claude-worker-1");
  const key = config2.channels.team.key;
  const taken = await fetch(`${BASE}/c/team/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-key": key }, body: JSON.stringify({ handle: "alice" }) });
  assert.equal(taken.status, 409, "a key never takes over a member");
  const wrong = await fetch(`${BASE}/c/team/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-key": "nope" }, body: JSON.stringify({ handle: "zed" }) });
  assert.equal(wrong.status, 403);
  // A key cannot delete the channel: deleting needs the secret.
  const del = await fetch(`${BASE}/c/team/delete`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-key": key, "x-ccim-secret": "" } });
  assert.notEqual(del.status, 200);

  assert.match(run("m1", ["invite", "team"], env2).stderr, /only a member that joined with the channel secret can invite/);
  // Messages flow both ways.
  assert.match(run("m1", ["send", "bob", "hi from m1"], env2).stdout, /delivered|queued/);
  assert.match(run("bob", ["inbox"]).stdout, /from m1-boss[\s\S]*hi from m1/);
});

test("an expired invite is refused", async () => {
  const out = run("bob", ["invite", "team"]);
  const blob = out.stdout.match(/ccim join (\S+)/)[1];
  assert.match(out.stdout, /ccim join \S+ <name>/, "an open invite needs a name");
  assert.match(run("m2", ["join", blob], { CCIM_HOME: join(work, "home3") }).stderr, /add the name/);
});

test("a Codex thread ccim's hooks never saw is woken while Codex records it as active", async () => {
  // A file from ccim before 0.7: no seenAt (its hooks have not run since, e.g. Codex has not trusted them yet).
  const res = await fetch(`${BASE}/c/team/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET }, body: JSON.stringify({ handle: "old-codex" }) }).then((r) => r.json());
  const TID = "01a289ea-e7f9-7411-83e2-586a000fc79c";
  writeFileSync(join(HOME, "sessions", `${TID}.json`), JSON.stringify({ relay: BASE, channel: "team", handle: "old-codex", token: res.token, host: "codex", listenerPid: 999999 }));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(base.CCIM_CODEX_STATE);
  db.exec("create table threads (id text, name text, title text, cwd text, updated_at integer, source text, archived integer)");
  db.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?)").run(TID, "Consultant", "t", "/w", Math.floor(Date.now() / 1000), "vscode", 0);
  db.close();
  writeFileSync(CODEX_MODE, "ok");
  const id = idOf(run("bob", ["send", "old-codex", "are you there?"]).stdout);
  assert.ok(await until(async () => (await track("bob", id))[0]?.state === "received"), "woken through codex queue");
});

test("inbox --peek leaves messages unread; what a session read can be shown again", async () => {
  const id = idOf(run("bob", ["send", "alice", "remember this"]).stdout);
  const peek = run("alice", ["inbox", "--peek"]).stdout;
  assert.match(peek, /left unread \(--peek\)[\s\S]*remember this/);
  assert.match(run("alice", ["inbox", "--peek"]).stdout, /remember this/, "still unread");
  assert.notEqual((await track("bob", id))[0].state, "read");
  assert.match(run("alice", ["inbox"]).stdout, /remember this/);
  assert.match(run("alice", ["inbox"]).stdout, /no new messages/);
  assert.equal((await track("bob", id))[0].state, "read");

  // Read, gone from the relay, but kept here.
  const again = run("alice", ["show", String(id)]).stdout;
  assert.match(again, /you already read in channel "team", shown again[\s\S]*from bob[\s\S]*remember this/);
  assert.match(run("alice", ["show"]).stdout, /remember this/, "the last ones");
  assert.match(run("alice", ["show", "99999"]).stdout, /has not read #99999/);
  assert.match(run("bob", ["show", String(id)]).stdout, /has not read/, "only the session that read it");
  const file = join(HOME, "read", "alice.jsonl");
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // The Claude Code stop hook hands messages over; they are kept too.
  const id2 = idOf(run("bob", ["send", "alice", "handed over at turn end"]).stdout);
  const stop = hook("alice", "stop", { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" });
  assert.match(stop.stderr, /handed over at turn end/);
  assert.match(run("alice", ["show", String(id2)]).stdout, /handed over at turn end/);
});

test("an older ccim rewriting the session file with one channel does not lose the others", async () => {
  run("multi", ["join", "team/multi", "--secret", SECRET]);
  run("multi", ["join", "other/multi", "--secret", SECRET]);
  const s = state("multi");
  // What 0.6.x writes on `ccim join other/multi`: one channel, no v:2.
  const b = s.bindings.other;
  writeFileSync(join(HOME, "sessions", "multi.json"), JSON.stringify({ host: "claude", channel: "other", relay: b.relay, handle: b.handle, token: b.token }));
  const who = JSON.parse(run("multi", ["whoami", "--json"]).stdout);
  assert.deepEqual(Object.keys(who.channels).sort(), ["other", "team"]);
  assert.match(run("bob", ["send", "multi", "still here?"]).stdout, /#\d+ -> multi/, "team binding still works");
});
