// End-to-end for addressing sessions by name: several channels per session, the innermost session as sender,
// joining the auto-join channel by itself, taking over the state of a restarted session, the roster, renaming, and
// `ccim spawn codex`. A local relay, the real plugin/bin/ccim, a stand-in `claude agents`, a stand-in `codex`, and
// fake Claude Code inbox sockets. All channel secrets are generated here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 21000 + Math.floor(Math.random() * 1000);
const INSPECTOR = 31000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const SECRET_A = randomBytes(24).toString("base64url");
const SECRET_B = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-addr-"));
const HOME = join(work, "home");
const AGENTS = join(work, "agents.json");
const FAKE_CLAUDE = join(work, "claude");
const FAKE_CODEX = join(work, "codex");
const CODEX_LOG = join(work, "codex.log");
const THREAD = randomUUID();
const ERIN9 = "e9e9e9e9-0000-4000-8000-000000000009";
// Two Codex threads started in the same moment: UUIDv7 ids with the same timestamp prefix.
const V7A = "01a28eff-3b2e-7d22-877f-2e121cbc1729";
const V7B = "01a28eff-3b2e-7aaa-8bbb-0000feed0042";
const codexName = (id) => `codex-${id.replace(/-/g, "").slice(-8)}`;

let relay, relayLog = "";
// Codex's own records of its threads (a stand-in for ~/.codex/state_5.sqlite).
async function codexRecord(id, fields = {}) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(work, "codex-state.sqlite"));
  db.exec("create table if not exists threads (id text primary key, name text, title text, cwd text, updated_at integer, source text, archived integer, has_user_event integer)");
  const r = { name: null, title: "t", cwd: "/w", updated_at: Math.floor(Date.now() / 1000), source: "vscode", archived: 0, has_user_event: 1, ...fields };
  db.prepare("insert or replace into threads values (?, ?, ?, ?, ?, ?, ?, ?)").run(id, r.name, r.title, r.cwd, r.updated_at, r.source, r.archived, r.has_user_event);
  db.close();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  writeFileSync(AGENTS, "[]");
  writeFileSync(FAKE_CLAUDE, `#!/bin/sh\ncat "${AGENTS}"\n`);
  // `codex exec` announces a thread and keeps running a moment, like a real task; `codex queue` is recorded.
  writeFileSync(FAKE_CODEX, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${CODEX_LOG}"\nif [ "$1" = exec ]; then echo '{"type":"thread.started","thread_id":"${THREAD}"}'; sleep 2; fi\n`);
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_CODEX, 0o755);
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  for (const s of sockets) s.server.close();
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env("x"), encoding: "utf8" });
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
    c.on("end", () => buf.trim() && box.posts.push(buf.trim().split("\n").map((l) => JSON.parse(l))));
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
  CCIM_CLAUDE: FAKE_CLAUDE,
  CCIM_CODEX: FAKE_CODEX,
  CCIM_CODEX_STATE: join(work, "codex-state.sqlite"),
  CCIM_TIDY_MS: "500",
  CLAUDE_CODE_MESSAGING_SOCKET: "",
  CLAUDE_CODE_MESSAGING_TOKEN: "",
  CLAUDE_CODE_SESSION_ID: "",
  CLAUDECODE: "",
  CODEX_THREAD_ID: "",
  CODEX_SANDBOX: "",
  CCIM_SPAWN: "",
  CCIM_CODEX_IDLE_MS: String(20 * 86400000),
};
const env = (session, extra = {}) => ({ ...base, CCIM_SESSION: session, CCIM_HOST: "claude", ...extra });
const run = (session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8", input });
const hook = (session, event, extra, body = {}) => run(session, ["hook", event, "--client", extra?.CCIM_HOST || "claude"], extra, JSON.stringify({ session_id: session, cwd: "/work/" + session, ...body }));
const state = (session) => JSON.parse(readFileSync(join(HOME, "sessions", `${session}.json`), "utf8"));
const codexCalls = () => (existsSync(CODEX_LOG) ? readFileSync(CODEX_LOG, "utf8").trim().split("\n").filter(Boolean) : []);
async function until(cond, ms = 15000) {
  for (let t = 0; t < ms && !(await cond()); t += 100) await sleep(100);
  return cond();
}

test("setup: bob is in two channels, alice in one", async () => {
  assert.equal(run("bob", ["join", "team-a/bob", "--secret", SECRET_A]).status, 0);
  assert.equal(run("bob", ["join", "team-b/bob", "--secret", SECRET_B]).status, 0);
  assert.deepEqual(Object.keys(state("bob").bindings).sort(), ["team-a", "team-b"]);
  assert.equal(run("alice", ["join", "team-a/alice", "--secret", SECRET_A]).status, 0);
  assert.equal(run("carol", ["join", "team-b/carol", "--secret", SECRET_B]).status, 0);
  assert.equal(run("dup", ["join", "team-b/alice", "--secret", SECRET_B]).status, 0);
});

test("send finds the name across channels; an ambiguous name must say the channel", async () => {
  assert.match(run("bob", ["send", "carol", "hi carol"]).stdout, /#\d+ -> team-b\/carol/);
  assert.match(run("bob", ["send", "alice", "hi"]).stderr, /"alice" is in several channels; use one of: team-a\/alice, team-b\/alice/);
  assert.match(run("bob", ["send", "team-a/alice", "hi alice"]).stdout, /-> team-a\/alice/);
  assert.match(run("bob", ["send", "nobody", "x"]).stderr, /no "nobody" in your channels/);
  assert.match(run("bob", ["send", "*", "x"]).stderr, /several channels/);
  // Inbox reads every channel.
  run("alice", ["send", "bob", "from a"]);
  run("carol", ["send", "bob", "from b"]);
  const out = run("bob", ["inbox"]).stdout;
  assert.match(out, /channel "team-a"[\s\S]*from a/);
  assert.match(out, /channel "team-b"[\s\S]*from b/);
});

test("the sender is the innermost session: Codex started from a Claude Code shell is Codex", async () => {
  const ps = join(work, "ps.txt");
  const who = (tree, extra = {}) => {
    writeFileSync(ps, tree);
    const r = spawnSync(process.execPath, [CLI, "whoami", "--json"], { env: { ...base, CLAUDE_CODE_SESSION_ID: "claude-outer", CODEX_THREAD_ID: "codex-inner", CCIM_FAKE_PS: ps, CCIM_FAKE_PID: "300", ...extra }, encoding: "utf8" });
    return JSON.parse(r.stdout);
  };
  // shell 300 <- codex 200 <- zsh 150 <- claude 100
  assert.deepEqual(who("300 200 /bin/zsh\n200 150 codex\n150 100 /bin/zsh\n100 1 claude\n"), { session: "codex-inner", client: "codex", version: JSON.parse(readFileSync(join(RELAY_DIR, "..", "app", "package.json"), "utf8")).version, channels: {} });
  // shell 300 <- claude 200 <- zsh 150 <- codex 100: a Claude Code started from Codex is Claude Code.
  assert.deepEqual(who("300 200 /bin/zsh\n200 150 claude\n150 100 /bin/zsh\n100 1 /Users/x/.codex/bin/codex-code-mode-host\n").session, "claude-outer");
  // No process list (Codex's sandbox): the sandbox marker decides.
  const r = spawnSync(process.execPath, [CLI, "whoami", "--json"], { env: { ...base, CLAUDE_CODE_SESSION_ID: "claude-outer", CODEX_THREAD_ID: "codex-inner", CODEX_SANDBOX: "seatbelt", PATH: "/nonexistent" }, encoding: "utf8" });
  assert.equal(JSON.parse(r.stdout).session, "codex-inner");
});

test("auto-join: a session joins the channel by itself under its own name, never taking another's", async () => {
  writeFileSync(join(HOME, "autojoin.json"), JSON.stringify({ channel: "team-a", enabled: true }));
  const erin = fakeInbox("erin");
  writeFileSync(AGENTS, JSON.stringify([{ sessionId: "erin-1", name: "Erin Task", state: "working", cwd: "/work/erin" }, { sessionId: "erin-2", name: "Erin Task", state: "working" }]));
  const start = hook("erin-1", "start", { CLAUDE_CODE_MESSAGING_SOCKET: `uds:${erin.path}` });
  assert.match(start.stdout, /joined to channel "team-a" as "erin-task"/);
  const erin2 = fakeInbox("erin2");
  hook("erin-2", "start", { CLAUDE_CODE_MESSAGING_SOCKET: `uds:${erin2.path}` });
  assert.equal(state("erin-2").bindings["team-a"].handle, "erin-task-rin2", "same name: the second gets a suffix");
  // A Codex thread joins once Codex has saved it and a person typed in it (prompt), not at start. Without a usable
  // name it gets one from its id.
  await codexRecord(V7A);
  await codexRecord(V7B);
  hook(V7A, "start", { CCIM_HOST: "codex" });
  assert.ok(!existsSync(join(HOME, "sessions", `${V7A}.json`)), "not at start");
  hook(V7A, "prompt", { CCIM_HOST: "codex" }, { prompt: "hello" });
  assert.equal(state(V7A).bindings["team-a"].handle, codexName(V7A));
  // The hook of a Codex thread has no thread id in its environment: the plugin's hook file says it is Codex.
  const r = spawnSync(process.execPath, [CLI, "hook", "stop", "--client", "codex"], { env: base, input: JSON.stringify({ session_id: V7B, cwd: "/work/v7b" }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(state(V7B).host, "codex");
  assert.equal(state(V7B).bindings["team-a"].handle, codexName(V7B), "same timestamp prefix, different name");
  // A session in no channel and with auto-join off leaves no file behind.
  writeFileSync(join(HOME, "autojoin.json"), JSON.stringify({ channel: "team-a", enabled: false }));
  hook("frank", "start", {});
  assert.ok(!existsSync(join(HOME, "sessions", "frank.json")));
  writeFileSync(join(HOME, "autojoin.json"), JSON.stringify({ channel: "team-a", enabled: true }));
  // Messages by name reach it through the daemon.
  run("bob", ["send", "team-a/erin-task", "welcome"]);
  assert.ok(await until(() => erin.posts.length === 1), "erin woken");
  assert.match(run("erin-1", ["inbox"]).stdout, /welcome/);
});

test("Codex threads that are not a conversation of their own do not join by themselves", async () => {
  const cases = {
    "01a28f01-4501-75b3-bffd-9ff6a6404d17": [{}, { CLAUDE_CODE_SESSION_ID: "the-claude-session-that-asked-for-a-review" }], // a review for Claude Code
    "01a28f02-0000-7000-8000-00000000ee01": [null, {}], // never saved by Codex (ephemeral)
    "01a28f02-0000-7000-8000-00000000ee02": [{ source: "exec" }, {}], // a one-off codex exec run
    "01a28f02-0000-7000-8000-00000000ee03": [{ source: '{"subagent":{"other":"guardian"}}' }, {}], // a subagent
    "01a28f02-0000-7000-8000-00000000ee04": [{ has_user_event: 0 }, {}], // nobody typed in it
    "01a28f02-0000-7000-8000-00000000ee05": [{ archived: 1 }, {}], // archived
  };
  for (const [id, [record, extra]] of Object.entries(cases)) {
    if (record) await codexRecord(id, record);
    for (const ev of ["start", "prompt", "stop"]) hook(id, ev, { CCIM_HOST: "codex", ...extra }, { prompt: "hi" });
    assert.ok(!existsSync(join(HOME, "sessions", `${id}.json`)), `${id}: no binding, no file`);
  }
});

test("leaving the auto-join channel sticks", async () => {
  assert.match(run("erin-2", ["leave"]).stdout, /will not join it again by itself/);
  hook("erin-2", "start", {});
  assert.equal(state("erin-2").bindings["team-a"], undefined);
});

test("a Claude Code session reopened under a new id takes over the state of its name", async () => {
  // erin-1 restarts as erin-9: its socket is gone, the name is the same.
  sockets.find((s) => s.path.endsWith("erin.sock")).server.close();
  writeFileSync(AGENTS, JSON.stringify([{ sessionId: ERIN9, name: "Erin Task", state: "working" }, { sessionId: "erin-2", name: "Erin Task" }]));
  const back = fakeInbox("erin-back");
  const start = hook(ERIN9, "start", { CLAUDE_CODE_MESSAGING_SOCKET: `uds:${back.path}` });
  assert.match(start.stdout, /as "erin-task"/);
  assert.ok(!existsSync(join(HOME, "sessions", "erin-1.json")));
  run("bob", ["send", "team-a/erin-task", "after restart"]);
  assert.ok(await until(() => back.posts.length === 1));
  assert.match(run(ERIN9, ["inbox"]).stdout, /after restart/);
});

test("a session resumed under a new id takes back a name an older ccim joined it under, even after auto-join gave it another", async () => {
  // dana: joined team-a by hand with an older ccim, so its file has no session name and only the legacy fields.
  const dana = run("dana-old", ["join", "team-a/dana", "--secret", SECRET_A]);
  assert.equal(dana.status, 0, dana.stderr);
  const st = state("dana-old");
  const b = st.bindings["team-a"];
  const gea = run("gea-openclaw", ["join", "team-a/gea", "--secret", SECRET_A], { CCIM_HOST: "plain" });
  assert.equal(gea.status, 0, gea.stderr);
  const g = Object.values(state("gea-openclaw").bindings)[0];
  writeFileSync(join(HOME, "sessions", "gea-openclaw.json"), JSON.stringify({ relay: g.relay, channel: "team-a", handle: g.handle, token: g.token, seenAt: 0 }));
  writeFileSync(join(HOME, "sessions", "dana-old.json"), JSON.stringify({ relay: b.relay, channel: "team-a", handle: b.handle, token: b.token, host: "claude", seenAt: Date.now(), wake: { socket: join(work, "gone.sock"), pid: 1 } }));
  // Installing ccim 0.9 moves the old file to the new layout once.
  const setup = run("x", ["setup", "--here"], { CCIM_CLAUDE_DIR: join(work, "claude-home") });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(state("dana-old").v, 3);
  // An OpenClaw agent's file from an old ccim: an id picked by hand, no client recorded. It stays a plain CLI member.
  assert.equal(state("gea-openclaw").host, "plain");
  assert.equal(state("gea-openclaw").name, undefined);
  run("x", ["tidy"]);
  assert.ok(existsSync(join(HOME, "sessions", "gea-openclaw.json")), "tidy never retires a plain CLI member");
  assert.match(run("bob", ["who"]).stdout, /\bgea\b/);
  assert.equal(state("dana-old").name, "dana");
  const sent = run("bob", ["send", "team-a/dana", "while dana was away"]);
  assert.match(sent.stdout, /queued/, sent.stdout + sent.stderr);
  // `claude --bg -n dana --resume`: a new session id, the old one no longer listed, already auto-joined with a suffix.
  const DANA = "d4d4d4d4-0000-4000-8000-00000000da4a";
  const agentsBefore = readFileSync(AGENTS, "utf8");
  writeFileSync(AGENTS, JSON.stringify([...JSON.parse(agentsBefore), { sessionId: DANA, name: "dana", state: "working" }]));
  const box = fakeInbox("dana-new");
  const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  const suffixed = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": config.channels["team-a"].secret }, body: JSON.stringify({ handle: "dana-da4a", ifAbsent: true }) }).then((r) => r.json());
  // The new session is already running and the daemon already listens for it under the suffixed name.
  writeFileSync(join(HOME, "sessions", `${DANA}.json`), JSON.stringify({ v: 2, host: "claude", name: "dana", inbox: { socket: box.path, token: "t" }, seenAt: Date.now(), bindings: { "team-a": { relay: BASE, handle: "dana-da4a", token: suffixed.token, auto: true } } }));
  assert.ok(await until(() => /dana-da4a online/.test(run("bob", ["who"]).stdout)), "listening under the suffixed name");
  const start = hook(DANA, "start", { CLAUDE_CODE_MESSAGING_SOCKET: box.path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  assert.match(start.stdout, /channel "team-a" as "dana"/);
  assert.ok(!existsSync(join(HOME, "sessions", "dana-old.json")), "the old file is gone");
  assert.doesNotMatch(run("bob", ["who"]).stdout, /dana-da4a/, "the suffixed name was given up");
  // The message queued for the old session is handed to the new one.
  assert.ok(await until(() => box.posts.length >= 1), "woken for the queued message");
  assert.match(run(DANA, ["inbox"]).stdout, /while dana was away/);
  writeFileSync(AGENTS, agentsBefore);
});

test("a session still running keeps its name; a new session of the same name does not take it", async () => {
  const live = fakeInbox("fred-live");
  const agentsBefore = readFileSync(AGENTS, "utf8");
  writeFileSync(AGENTS, JSON.stringify([...JSON.parse(agentsBefore), { sessionId: "fred-1", name: "fred" }, { sessionId: "fred-2", name: "fred" }]));
  hook("fred-1", "start", { CLAUDE_CODE_MESSAGING_SOCKET: live.path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  hook("fred-2", "start", { CLAUDE_CODE_MESSAGING_SOCKET: fakeInbox("fred-2").path, CLAUDE_CODE_MESSAGING_TOKEN: "t" });
  assert.ok(existsSync(join(HOME, "sessions", "fred-1.json")), "fred-1 kept");
  assert.notEqual(state("fred-2").bindings["team-a"]?.handle, state("fred-1").bindings["team-a"]?.handle);
  writeFileSync(AGENTS, agentsBefore);
});

test("roster: every member of the auto-join channel, with client, id and reachability", async () => {
  const rows = JSON.parse(run("bob", ["roster", "--json"]).stdout);
  const erin = rows.find((r) => r.handle === "erin-task");
  assert.equal(erin.client, "claude");
  assert.equal(erin.id, ERIN9);
  assert.equal(erin.name, "Erin Task");
  assert.equal(erin.state, "working");
  assert.ok(["online", "offline"].includes(erin.reachable));
  assert.ok(rows.every((r) => r.channel === "team-a"), "only the auto-join channel");
  assert.equal(rows.find((r) => r.handle === codexName(V7A)).client, "codex", "unnamed but active: listed");
  assert.match(run("bob", ["who", "--all"]).stdout, /team-a\/erin-task {2}claude {2}e9e9e9e9/);
  // Reaching a local session by its id.
  assert.match(run("bob", ["send", "e9e9e9e9", "by id"]).stdout, /-> team-a\/erin-task/);
  run(ERIN9, ["inbox"]);
});

test("rename: the new name is taken, the old one is gone; unread messages block it", async () => {
  run("bob", ["send", "team-a/erin-task", "unread"]);
  assert.match(run(ERIN9, ["name", "erin"]).stderr, /waiting under "erin-task"/);
  run(ERIN9, ["inbox"]);
  assert.match(run(ERIN9, ["name", "bob"]).stderr, /"bob" is taken/);
  assert.match(run(ERIN9, ["name", "erin"]).stdout, /now "erin" in channel "team-a" \(was "erin-task"\)/);
  assert.match(run("bob", ["send", "team-a/erin-task", "x"]).stderr, /no "erin-task"/);
  // The daemon listens under the new name: the message wakes the session.
  const back = sockets.find((s) => s.path.endsWith("erin-back.sock"));
  const before = back.posts.length;
  assert.ok(await until(() => /erin online/.test(run("bob", ["who"]).stdout)), "listening under the new name");
  assert.match(run("bob", ["send", "team-a/erin", "hello erin"]).stdout, /-> team-a\/erin: delivered/);
  assert.ok(await until(() => back.posts.length > before), "woken under the new name");
  run(ERIN9, ["inbox"]);
});

test("a binding changed in the session file gets its own connection, even when the old one was never closed", async () => {
  // The relay keeps erin's old connection open (no leave); the file now holds a different binding for team-a.
  const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  const j = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": config.channels["team-a"].secret }, body: JSON.stringify({ handle: "erin-next", ifAbsent: true }) }).then((r) => r.json());
  const s = state(ERIN9);
  writeFileSync(join(HOME, "sessions", `${ERIN9}.json`), JSON.stringify({ ...s, bindings: { ...s.bindings, "team-a": { relay: BASE, handle: "erin-next", token: j.token } } }));
  assert.ok(await until(() => /erin-next online/.test(run("bob", ["who"]).stdout)), "the daemon listens for the new binding");
  const back = sockets.find((x) => x.path.endsWith("erin-back.sock"));
  const before = back.posts.length;
  run("bob", ["send", "team-a/erin-next", "to the new binding"]);
  assert.ok(await until(() => back.posts.length > before), "woken");
  run(ERIN9, ["inbox"]);
});

test("spawn codex: the session has its name from the start and gets messages through codex queue --resume", async () => {
  writeFileSync(join(HOME, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(HOME, "config.json"), "utf8")), managers: ["bob"] }));
  const out = run("bob", ["spawn", "codex", "fix-login", "--cwd", work, "fix the login bug"]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`started Codex session "fix-login" \\(thread ${THREAD}\\)`));
  assert.match(out.stdout, /reports to "bob"/);
  const exec = readFileSync(CODEX_LOG, "utf8");
  assert.match(exec, /fix the login bug/);
  assert.match(exec, /Your ccim name is "fix-login" in channel "team-a"/);
  assert.match(exec, /report to "bob"/);
  assert.match(exec, /"bob" speak for your user/);
  assert.equal(state(THREAD).bindings["team-a"].handle, "fix-login");
  assert.equal(state(THREAD).host, "codex");
  // The thread's own first hook finds its state already there and does not join again under another name.
  hook(THREAD, "start", { CCIM_HOST: "codex", CCIM_SPAWN: "fix-login" });
  assert.deepEqual(Object.keys(state(THREAD).bindings), ["team-a"]);
  assert.match(run("bob", ["spawn", "codex", "fix-login", "--cwd", work, "again"]).stderr, /"fix-login" is taken/);

  const before = codexCalls().filter((c) => c.startsWith("queue")).length;
  run("bob", ["send", "team-a/fix-login", "how is it going?"]);
  assert.ok(await until(() => codexCalls().filter((c) => c.startsWith("queue")).length > before), "codex queued");
  const q = codexCalls().filter((c) => c.startsWith("queue")).at(-1);
  assert.match(q, new RegExp(`^queue --resume --thread ${THREAD} --message \\[ccim\\] new message\\(s\\) in channel "team-a" for "fix-login"`));
  assert.ok(!q.includes("how is it going"), "only the notice goes into Codex");
});

test("spawn: if the thread's hook runs first, it claims the name itself", async () => {
  // Simulate the order: the pending name exists, the thread's SessionStart arrives before spawn reads the thread id.
  mkdirSync(join(HOME, "spawn"), { recursive: true });
  const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  const joined = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": config.channels["team-a"].secret }, body: JSON.stringify({ handle: "early-bird", ifAbsent: true }) }).then((r) => r.json());
  writeFileSync(join(HOME, "spawn", "early-bird.pending.json"), JSON.stringify({ relay: BASE, channel: "team-a", token: joined.token, cwd: work, at: Date.now() }));
  hook("thread-early", "start", { CCIM_HOST: "codex", CCIM_SPAWN: "early-bird" });
  assert.equal(state("thread-early").bindings["team-a"].handle, "early-bird");
  assert.ok(!existsSync(join(HOME, "spawn", "early-bird.pending.json")));
});

test("a Codex thread in focus mode is woken once when its turn ends, never in a loop", async () => {
  run(THREAD, ["focus", "on"], { CCIM_HOST: "codex" });
  run("bob", ["send", "team-a/fix-login", "held back"]);
  const n = () => codexCalls().filter((c) => c.startsWith("queue")).length;
  await sleep(2500);
  const before = n();
  assert.equal(before, n(), "focus holds the wake");
  hook(THREAD, "stop", { CCIM_HOST: "codex" });
  assert.ok(await until(() => n() === before + 1), "woken once the turn ended");
  await sleep(1500);
  hook(THREAD, "stop", { CCIM_HOST: "codex" });
  await sleep(2500);
  assert.equal(n(), before + 1, "not again for the same messages");
  assert.match(run(THREAD, ["inbox"], { CCIM_HOST: "codex" }).stdout, /held back/);
  run(THREAD, ["focus", "off"], { CCIM_HOST: "codex" });
});

test("sessions that are gone give up their names; ones joined by hand stay unless the session was removed", async () => {
  const day = 86400000;
  const age = (sid, ms, extra = {}) => writeFileSync(join(HOME, "sessions", `${sid}.json`), JSON.stringify({ ...state(sid), seenAt: Date.now() - ms, inbox: null, ...extra }));
  const gone = (sid) => !existsSync(join(HOME, "sessions", `${sid}.json`));

  // An archived Codex thread: at once.
  await codexRecord(V7B, { archived: 1 });
  // A Codex thread Codex never saved, auto-joined, unseen for 2 days (written as an earlier ccim would have).
  const EPH = "01a28f03-0000-7000-8000-00000000eeee";
  const j = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET_A }, body: JSON.stringify({ handle: "codex-0000eeee", ifAbsent: true }) }).then((r) => r.json());
  writeFileSync(join(HOME, "sessions", `${EPH}.json`), JSON.stringify({ v: 2, host: "codex", seenAt: Date.now() - 2 * day, bindings: { "team-a": { relay: BASE, handle: "codex-0000eeee", token: j.token, auto: true } } }));
  // A named Claude Code background session that was removed (no longer listed), joined by hand.
  writeFileSync(AGENTS, JSON.stringify(JSON.parse(readFileSync(AGENTS, "utf8")).filter((a) => a.sessionId !== ERIN9)));
  const erinName = state(ERIN9).bindings["team-a"].handle;
  age(ERIN9, 2 * day);
  const GINA = "9a9a9a9a-0000-4000-8000-00000000a1a1";
  // A Claude Code session that is gone but was seen 10 minutes ago: kept for now (it may be coming back).
  const g = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET_A }, body: JSON.stringify({ handle: "gina", ifAbsent: true }) }).then((r) => r.json());
  writeFileSync(join(HOME, "sessions", `${GINA}.json`), JSON.stringify({ v: 2, host: "claude", name: "Gina", seenAt: Date.now() - 600000, inbox: null, bindings: { "team-a": { relay: BASE, handle: "gina", token: g.token } } }));
  // carol joined by hand, has no name, not listed: kept.
  age("carol", 30 * day);

  assert.ok(await until(() => gone(V7B) && gone(EPH) && gone(ERIN9), 10000), "archived, never saved, removed: gone");
  assert.match(run("bob", ["send", `team-a/${codexName(V7B)}`, "x"]).stderr, /no "codex-/);
  assert.match(run("bob", ["send", `team-a/${erinName}`, "x"]).stderr, new RegExp(`no "${erinName}"`), "the name is free again");
  assert.ok(!gone(GINA), "seen recently: kept");
  assert.ok(!gone("carol"), "joined by hand: kept");
  assert.ok(!gone(V7A), "a live Codex thread: kept");

  // If Claude Code's list cannot be read, nothing is decided from it.
  writeFileSync(FAKE_CLAUDE, "#!/bin/sh\nexit 1\n");
  age(GINA, 2 * day);
  await sleep(2000);
  assert.ok(!gone(GINA), "list unreadable: kept");
  writeFileSync(FAKE_CLAUDE, `#!/bin/sh\ncat "${AGENTS}"\n`);
  assert.ok(await until(() => gone(GINA), 10000), "list readable again: gone");
});

test("whoever holds the secret can remove a member nobody holds any more", async () => {
  await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET_A }, body: JSON.stringify({ handle: "orphan", ifAbsent: true }) });
  const wrong = await fetch(`${BASE}/c/team-a/remove-member`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": "nope" }, body: JSON.stringify({ handle: "orphan" }) });
  assert.equal(wrong.status, 403);
  assert.match(run("bob", ["remove", "team-a/orphan"]).stdout, /removed "orphan" from channel "team-a"/);
  assert.match(run("bob", ["send", "team-a/orphan", "x"]).stderr, /no "orphan"/);
  assert.match(run("bob", ["remove", "team-a/orphan"]).stderr, /no "orphan"/);
});

test("roster lists named and recently seen members; --all lists everyone", async () => {
  const j = await fetch(`${BASE}/c/team-a/join`, { method: "POST", headers: { "content-type": "application/json", "x-ccim-secret": SECRET_A }, body: JSON.stringify({ handle: "codex-1111aaaa", ifAbsent: true }) }).then((r) => r.json());
  writeFileSync(join(HOME, "sessions", "old-codex.json"), JSON.stringify({ v: 2, host: "codex", seenAt: Date.now() - 3 * 86400000, bindings: { "team-a": { relay: BASE, handle: "codex-1111aaaa", token: j.token } } }));
  const short = run("bob", ["roster"]).stdout;
  assert.doesNotMatch(short, /codex-1111aaaa/);
  assert.match(short, /more without a name and not seen in the last day; `ccim roster --all`/);
  assert.match(short, /team-a\/bob/);
  const all = run("bob", ["roster", "--all"]);
  assert.match(all.stdout, /codex-1111aaaa/, all.stdout + all.stderr);
});
