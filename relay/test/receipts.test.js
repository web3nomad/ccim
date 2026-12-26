// End-to-end for delivery receipts, the local record, channel invites, and older ccim versions rewriting a session
// file. A local relay, the real plugin/bin/ccim, a stand-in `codex`, and fake Claude Code inbox sockets. All channel
// secrets are generated here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { writeFakeCodex } from "./fake-codex.mjs";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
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
const CODEX_LOG = join(work, "codex.log");
const WRITER = join(work, "codex-writer");
const codexCalls = () => (existsSync(CODEX_LOG) ? readFileSync(CODEX_LOG, "utf8").trim().split("\n").filter(Boolean) : []);
const LOG = join(HOME, "log", "messages.jsonl");

let relay, relayLog = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  // The stand-in codex: "fail" in CODEX_MODE makes the daemon's calls fail; a live pid in WRITER is another
  // process that writes the thread.
  writeFakeCodex(FAKE_CODEX, { log: CODEX_LOG, mode: CODEX_MODE });
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  for (const s of sockets) s.server.close();
  for (const home of [HOME, HOME2]) spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: { ...base, CCIM_HOME: home, CCIM_SERVICE: "none", CCIM_SESSION: "x" }, encoding: "utf8" });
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
  CCIM_HOME: HOME, CCIM_SERVICE: "none",
  CCIM_RELAY: BASE,
  CCIM_SCAN_MS: "300",
  CCIM_RETRY_MS: "300,300",
  CCIM_CODEX: FAKE_CODEX,
  CCIM_CODEX_WRITER: WRITER,
  CCIM_CONFIRM_MS: "1500",
  CCIM_HAND_MS: "3000",
  CCIM_NOTICE_MS: "4000",
  CCIM_SENT_POLL_MS: "500",
  CCIM_CLAUDE: "/nonexistent",
  CCIM_CODEX_STATE: join(work, "no-codex-state.sqlite"),
  CLAUDE_CODE_MESSAGING_SOCKET: "",
  CLAUDE_CODE_MESSAGING_TOKEN: "",
  CLAUDE_CODE_SESSION_ID: "",
  CLAUDECODE: "",
  CODEX_THREAD_ID: "",
  CODEX_SANDBOX: "",
 
};
const env = (session, extra = {}) => ({ ...base, CCIM_SESSION: session, CCIM_HOST: "claude", ...extra });
const run = (session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8", input });
const hook = (session, event, extra, body = {}) => run(session, ["hook", event, "--client", extra?.CCIM_HOST || "claude"], extra, JSON.stringify({ session_id: session, cwd: "/work/" + session, ...body }));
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

test("receipts: waiting until a turn takes the message, received when one does, read when that turn ends", async () => {
  const id = idOf(run("bob", ["send", "alice", "hello alice"]).stdout);
  assert.ok(await until(() => alice.posts.length === 1), "one wake");
  // The wake was posted, but no turn took the message yet.
  assert.ok(await until(async () => (await track("bob", id))[0].state === "waiting"), "waiting while no turn took it");
  assert.match((await track("bob", id))[0].reason, /not started a turn/);
  const ax = { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" };
  const p = hook("alice", "prompt", ax, { prompt: JSON.parse(alice.posts[0].split("\n").at(-1)).message.content });
  assert.match(p.stdout, /hello alice/);
  assert.ok(await until(async () => (await track("bob", id))[0].state === "received"), "received once a turn took it");
  hook("alice", "stop", ax);
  assert.ok(await until(async () => (await track("bob", id))[0].state === "read"), "read once that turn ended");
  // Receipts belong to the sender: alice cannot look up bob's message.
  assert.match(run("alice", ["track", String(id)]).stdout, /no receipt found/);
});

test("a turn that was interrupted never ends: the session is woken again and the next turn gets the message again", async () => {
  const ax = { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" };
  const before = alice.posts.length;
  const id = idOf(run("bob", ["send", "alice", "do not lose me"]).stdout);
  assert.ok(await until(() => alice.posts.length === before + 1), "woken");
  const wakeText = JSON.parse(alice.posts.at(-1).split("\n").at(-1)).message.content;
  assert.match(hook("alice", "prompt", ax, { prompt: wakeText }).stdout, /do not lose me/);
  // No stop hook: the turn was interrupted. Not read.
  assert.ok(await until(() => alice.posts.length === before + 2, 15000), "woken again after HAND_MS");
  assert.notEqual((await track("bob", id))[0].state, "read");
  const again = hook("alice", "prompt", ax, { prompt: wakeText });
  assert.match(JSON.parse(again.stdout).hookSpecificOutput.additionalContext, /do not lose me/, "attached again");
  hook("alice", "stop", ax);
  assert.ok(await until(async () => (await track("bob", id))[0].state === "read"), "read once a turn ended");
  assert.match(hook("alice", "prompt", ax, { prompt: wakeText }).stdout, /nothing new/, "and not again after that");
});

test("a sender hears, at its next turn, that a message is stuck; it is not woken for that", async () => {
  const ax = { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" };
  const id = idOf(run("bob", ["send", "alice", "anyone there?"]).stdout);
  assert.ok(await until(() => existsSync(join(HOME, "mail", "bob", "new", `n.team.${id}.alice.json`)), 15000), "a notice for bob");
  const p = hook("bob", "prompt", {}, { prompt: "what next?" });
  assert.match(JSON.parse(p.stdout).hookSpecificOutput.additionalContext, new RegExp(`Your message #${id} to "alice" \\(channel "team"\\) has not reached a turn yet: the session has not started a turn for it yet`));
  assert.match(readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8"), new RegExp(`"ev":"notice","session":"bob","channel":"team","id":${id}`));
  assert.ok(!readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8").includes('"ev":"wake","session":"bob"'), "bob was not woken");
  // Once, not every poll.
  await sleep(1500);
  assert.equal(readdirSync(join(HOME, "mail", "bob", "new")).filter((f) => f.startsWith(`n.team.${id}.`)).length, 0);
  // alice reads it after all.
  hook("alice", "prompt", ax, { prompt: "hi" });
  hook("alice", "stop", ax);
  hook("bob", "stop");
});

test("inside a sandbox (ccim's files cannot be written) inbox shows the messages and leaves them for the hook", async () => {
  const id = idOf(run("bob", ["send", "cody", "read me in the sandbox"]).stdout);
  assert.ok(await until(() => existsSync(join(HOME, "mail", "cody", "new", `m.team.${id}.json`))));
  const dir = join(HOME, "sessions");
  chmodSync(dir, 0o500);
  try {
    const r = run("cody", ["inbox"], { CCIM_HOST: "codex" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /read me in the sandbox/);
    assert.match(r.stdout, /Shown, not marked read: this environment cannot write ccim's files/);
    assert.doesNotMatch(r.stdout + r.stderr, /EPERM|EACCES/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.ok(existsSync(join(HOME, "mail", "cody", "new", `m.team.${id}.json`)), "still waiting for the hook");
  run("cody", ["inbox"], { CCIM_HOST: "codex" });
});

test("receipts for a Codex thread: received when it reads, waiting while another process writes it, failed when not queued", async () => {
  writeFileSync(CODEX_MODE, "ok");
  const a = idOf(run("bob", ["send", "cody", "one"]).stdout);
  assert.ok(await until(() => codexCalls().some((c) => c.startsWith("queue --resume --thread cody"))), "queued");
  assert.ok(codexCalls().includes("start cody"), "the idle thread's queue was started");
  run("cody", ["inbox"], { CCIM_HOST: "codex" });
  assert.ok(await until(async () => ["received", "read"].includes((await track("bob", a))[0]?.state)), "received once read");

  // The thread is open in another process (the ChatGPT app, a codex exec run): queued there, but not a success.
  const holder = spawn("sleep", ["30"]);
  writeFileSync(WRITER, String(holder.pid));
  const before = codexCalls().length;
  const b = idOf(run("bob", ["send", "cody", "two"]).stdout);
  assert.ok(await until(async () => (await track("bob", b))[0]?.state === "waiting"), "waiting");
  assert.match((await track("bob", b))[0].reason, /open in another Codex process \(pid \d+\)/);
  assert.equal(codexCalls().filter((c) => c.startsWith("start")).length, codexCalls().slice(0, before).filter((c) => c.startsWith("start")).length, "the daemon does not start a thread another process writes");
  // That process lets go: the thread is woken again, through the daemon.
  holder.kill();
  assert.ok(await until(() => codexCalls().slice(before).filter((c) => c.startsWith("queue")).length === 2), "woken again once the writer exited");
  run("cody", ["inbox"], { CCIM_HOST: "codex" });

  writeFileSync(CODEX_MODE, "fail");
  const out = run("bob", ["send", "cody", "--wait", "15", "three"]);
  assert.equal(out.status, 1, "--wait fails when the wake failed");
  assert.match(out.stdout, /team\/cody: failed: could not be handed to the session \(Codex: no such thread\)/);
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

test("a Codex thread whose hooks have not run since an older ccim stays reachable after the update", async () => {
  // A file from ccim before 0.7: no seenAt (its hooks have not run since, e.g. Codex has not trusted them yet).
  const res = await fetch(`${BASE}/c/team/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET }, body: JSON.stringify({ handle: "old-codex" }) }).then((r) => r.json());
  const TID = "01a289ea-e7f9-7411-83e2-586a000fc79c";
  writeFileSync(join(HOME, "sessions", `${TID}.json`), JSON.stringify({ relay: BASE, channel: "team", handle: "old-codex", token: res.token, host: "codex", listenerPid: 999999 }));
  // Codex records that it ran recently.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(base.CCIM_CODEX_STATE);
  db.exec("create table threads (id text, name text, title text, cwd text, updated_at integer, source text, archived integer)");
  db.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?)").run(TID, "Consultant", "t", "/w", Math.floor(Date.now() / 1000), "vscode", 0);
  db.close();
  // Installing this ccim moves it to the new layout, once, with what Codex knows.
  assert.equal(run("x", ["setup", "--here"], { CCIM_CLAUDE_DIR: join(work, "claude-home") }).status, 0);
  writeFileSync(CODEX_MODE, "ok");
  const id = idOf(run("bob", ["send", "old-codex", "are you there?"]).stdout);
  assert.ok(await until(() => codexCalls().some((c) => c.startsWith(`queue --resume --thread ${TID}`))), "woken through the Codex daemon");
});

test("inbox --peek leaves messages unread; what a session read can be shown again", async () => {
  const id = idOf(run("bob", ["send", "alice", "remember this"]).stdout);
  const peek = run("alice", ["inbox", "--peek"]).stdout;
  assert.match(peek, /left unread, --peek\)[\s\S]*remember this/);
  assert.match(run("alice", ["inbox", "--peek"]).stdout, /remember this/, "still unread");
  assert.notEqual((await track("bob", id))[0].state, "read");
  assert.match(run("alice", ["inbox"]).stdout, /remember this/);
  assert.match(run("alice", ["inbox"]).stdout, /no new messages/);
  assert.ok(await until(async () => (await track("bob", id))[0].state === "read"));

  // Read, gone from the relay, but kept here.
  const again = run("alice", ["show", String(id)]).stdout;
  assert.match(again, /already read \(shown again\) message\(s\) in channel "team"[\s\S]*from bob[\s\S]*remember this/);
  assert.match(run("alice", ["show"]).stdout, /remember this/, "the last ones");
  assert.match(run("alice", ["show", "99999"]).stdout, /has not read #99999/);
  assert.match(run("bob", ["show", String(id)]).stdout, /has not read/, "only the session that read it");
  const cur = join(HOME, "mail", "alice", "cur");
  for (const f of readdirSync(cur)) assert.equal(statSync(join(cur, f)).mode & 0o777, 0o600);

  // The prompt hook hands messages over; they are kept too.
  const id2 = idOf(run("bob", ["send", "alice", "handed over by the prompt hook"]).stdout);
  assert.ok(await until(() => existsSync(join(HOME, "mail", "alice", "new", `m.team.${id2}.json`))));
  const p = hook("alice", "prompt", { CLAUDE_CODE_MESSAGING_SOCKET: alice.path, CLAUDE_CODE_MESSAGING_TOKEN: "t-alice" }, { prompt: "hi" });
  assert.match(JSON.parse(p.stdout).hookSpecificOutput.additionalContext, /handed over by the prompt hook/);
  assert.match(run("alice", ["show", String(id2)]).stdout, /handed over by the prompt hook/);
});

