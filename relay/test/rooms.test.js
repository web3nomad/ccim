// Rooms end to end: a local relay, the real plugin/bin/ccim, a stand-in for the Claude Code inbox socket and a
// stand-in `codex` that records what `codex queue` was asked to deliver. All secrets are generated here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFakeCodex } from "./fake-codex.mjs";
import { randomBytes } from "node:crypto";

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(RELAY_DIR, "..", "app", "ccim.js");
const PORT = 24000 + Math.floor(Math.random() * 500);
const INSPECTOR = 9500 + Math.floor(Math.random() * 300);
const BASE = `http://localhost:${PORT}`;
const SECRET = randomBytes(24).toString("base64url");
const work = mkdtempSync(join(tmpdir(), "ccim-rooms-"));
const HOME = join(work, "home");
const CODEX_LOG = join(work, "codex.log");
const FAKE_CODEX = join(work, "codex");
const CODEX_FAILS = join(work, "codex-fails");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let relay, relayLog = "", inbox;
before(async () => {
  // Fails (like a busy or unreachable Codex) as many times as CODEX_FAILS says, then records the call.
  writeFakeCodex(FAKE_CODEX, { log: CODEX_LOG, fails: CODEX_FAILS });
  inbox = { path: join(work, "alice.sock"), posts: [] };
  inbox.server = createServer((c) => {
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => buf.trim() && inbox.posts.push(buf.trim().split("\n").map((l) => JSON.parse(l))));
  });
  inbox.server.listen(inbox.path);
  relay = spawn(join(RELAY_DIR, "node_modules", ".bin", "wrangler"), ["dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false"], { cwd: RELAY_DIR, stdio: ["ignore", "pipe", "pipe"] });
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  for (let i = 0; i < 120 && !/Ready on/.test(relayLog); i++) await sleep(500);
  assert.match(relayLog, /Ready on/, relayLog);
});

after(() => {
  for (const s of ["alice-session", "bob-session", "carol-session"]) spawnSync(process.execPath, [CLI, "hook", "end"], { env: env(s), input: JSON.stringify({ session_id: s }) });
  // A Codex waker outlives SessionEnd by design, so the test stops it itself.
  for (const s of ["alice-session", "bob-session", "carol-session"]) {
    const f = join(HOME, "rooms", `${s}.json`);
    const pid = existsSync(f) && JSON.parse(readFileSync(f, "utf8")).wake?.pid;
    if (pid) try { process.kill(pid); } catch {}
  }
  spawnSync(process.execPath, [CLI, "daemon", "stop"], { env: env("alice-session"), encoding: "utf8" });
  inbox.server.close();
  relay?.kill();
  rmSync(work, { recursive: true, force: true });
});

const ALICE = () => ({ CLAUDE_CODE_MESSAGING_SOCKET: `uds:${inbox.path}`, CLAUDE_CODE_MESSAGING_TOKEN: "tok-alice" });
const env = (session, extra = {}) => ({
  ...process.env,
  CCIM_HOME: HOME, CCIM_SERVICE: "none",
  CCIM_SESSION: session,
  CCIM_HOST: "claude",
  CCIM_RELAY: BASE,
  CCIM_CODEX: FAKE_CODEX,
  CCIM_ROOM_RETRY_MS: "500,500,500,500",
  CLAUDE_CODE_MESSAGING_SOCKET: "",
  CLAUDE_CODE_MESSAGING_TOKEN: "",
  CODEX_THREAD_ID: "",
  CODEX_SANDBOX: "",
  ...extra,
});
const run = (session, args, extra, input) => spawnSync(process.execPath, [CLI, ...args], { env: env(session, extra), encoding: "utf8", input });
// Wake notes queued into Codex threads (the daemon's other calls, such as starting a queue, are left out).
const codexCalls = () => (existsSync(CODEX_LOG) ? readFileSync(CODEX_LOG, "utf8").trim().split("\n").filter((l) => l.startsWith("queue")) : []);
const posts = () => inbox.posts.map((lines) => lines.at(-1).message.content);
async function until(cond, ms = 15000) {
  for (let t = 0; t < ms && !cond(); t += 100) await sleep(100);
  return cond();
}
const roomToken = (session, room) => JSON.parse(readFileSync(join(HOME, "rooms", `${session}.json`), "utf8")).memberships.find((m) => m.room === room).token;
const raw = async (method, op, token, body) => {
  const res = await fetch(`${BASE}/c/team/${op}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  return res.status;
};

let invite, wakeEpoch;
test("a channel member opens a room and invites a session that is in no channel", async () => {
  assert.equal(run("alice-session", ["join", "team/alice", "--secret", SECRET], ALICE()).status, 0);
  assert.equal(run("dave-session", ["join", "team/dave", "--secret", SECRET]).status, 0);
  const opened = run("alice-session", ["room", "open", "design"], ALICE());
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /opened room "design"/);
  const inv = run("alice-session", ["room", "invite", "design", "--as", "bob"], ALICE());
  assert.equal(inv.status, 0, inv.stderr);
  assert.ok(!inv.stdout.includes(SECRET), "the invite never carries the channel secret");
  invite = inv.stdout.match(/ccim room join (\S+)/)[1];
  const joined = run("bob-session", ["room", "join", invite], { CCIM_HOST: "codex" });
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /joined room "design" as "bob"/);
  assert.match(run("carol-session", ["room", "join", invite]).stderr, /used or invalid/, "an invite works once");
});

test("a room-only member reaches nothing in the channel but its room", async () => {
  const bob = roomToken("bob-session", "design");
  assert.equal(await raw("GET", "who", bob), 401);
  assert.equal(await raw("POST", "send", bob, { to: "alice", text: "hi" }), 401);
  assert.equal(await raw("GET", "inbox", bob), 401);
  assert.equal(await raw("POST", "room-invite", bob, { room: "design", name: "eve" }), 401);
  // Channel broadcasts do not reach it.
  assert.equal(run("dave-session", ["send", "*", "to everyone in the channel"]).status, 0);
  assert.equal((await fetch(`${BASE}/c/team/room-log?after=0`, { headers: { authorization: `Bearer ${bob}` } }).then((r) => r.json())).messages.length, 0);
  // A channel member who was not invited cannot enter, and taking bob's name is refused.
  assert.match(run("dave-session", ["room", "open", "design"]).stderr, /not in it/);
  assert.match(run("alice-session", ["room", "invite", "design", "--as", "bob"], ALICE()).stderr, /already a member/);
});

test("a message is only recorded unless it names someone; a wake carries no text", async () => {
  const before = codexCalls().length;
  assert.match(run("alice-session", ["room", "say", "design", "just for the record"], ALICE()).stdout, /recorded, nobody woken/);
  await sleep(3000);
  assert.equal(codexCalls().length, before, "a silent message wakes nobody");

  const said = run("alice-session", ["room", "say", "design", "--wake", "bob", "SECRET PLAN: review the schema"], ALICE());
  assert.match(said.stdout, /woke bob/);
  assert.ok(await until(() => codexCalls().length > before), "bob's Codex was queued");
  const call = codexCalls().at(-1);
  assert.match(call, /^queue --resume --thread bob-session/, "a thread nobody has open is resumed");
  assert.match(call, /\[ccim\] you were called in room "design" \(channel "team"\)\. They are attached below/);
  const box = join(HOME, "mail", "bob-session", "new");
  wakeEpoch = String(JSON.parse(readFileSync(join(box, readdirSync(box).find((f) => f.startsWith("r."))), "utf8")).epoch);
  assert.ok(!call.includes("SECRET PLAN"), "the text never goes through the wake");

  const read = run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" });
  assert.match(read.stdout, /just for the record/);
  assert.match(read.stdout, /SECRET PLAN/);
  assert.match(read.stdout, /ccim delivered these messages from the sessions named above/);
  assert.match(run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" }).stdout, /no new messages/);
});

test("a wake Codex did not accept is retried, and delivered once", async () => {
  writeFileSync(CODEX_FAILS, "2");
  const before = codexCalls().length;
  assert.match(run("alice-session", ["room", "say", "design", "--wake", "bob", "retry me"], ALICE()).stdout, /woke bob/);
  assert.ok(await until(() => codexCalls().length > before), "delivered after two failures");
  assert.equal(readFileSync(CODEX_FAILS, "utf8").trim(), "0", "both failures were retried");
  await sleep(3000);
  assert.equal(codexCalls().length, before + 1, "a delivered notice is not sent again");
  assert.match(readFileSync(join(HOME, "log", "daemon.jsonl"), "utf8"), /"ev":"wake-failed","session":"bob-session".*thread unavailable/);
  rmSync(CODEX_FAILS);
  assert.match(run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" }).stdout, /retry me/);
});

test("a Codex thread nobody has open (after SessionEnd) is still woken", async () => {
  assert.equal(run("bob-session", ["hook", "end", "--client", "codex"], { CCIM_HOST: "codex" }, JSON.stringify({ session_id: "bob-session" })).status, 0);
  const before = codexCalls().length;
  assert.match(run("alice-session", ["room", "say", "design", "--wake", "bob", "after the exec ended"], ALICE()).stdout, /woke bob/);
  assert.ok(await until(() => codexCalls().length > before), "the waker survived SessionEnd and resumed the thread");
  assert.match(codexCalls().at(-1), /^queue --resume --thread bob-session/);
  run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" });
});

test("bob answers and wakes alice's Claude Code through its inbox, with the notice only", async () => {
  const before = posts().length;
  assert.equal(run("bob-session", ["room", "say", "design", "--wake", "alice", "looks fine to me"], { CCIM_HOST: "codex" }).status, 0);
  assert.ok(await until(() => posts().length > before));
  assert.match(posts().at(-1), /^\[ccim\] you were called in room "design"/);
  assert.ok(!posts().at(-1).includes("looks fine"));
});

test("say catches up first; a message is the sender's, with no other marking; unknown options are refused", async () => {
  assert.match(run("alice-session", ["room", "say", "design", "--xd", "x"], ALICE()).stderr, /usage: ccim room say/);
  const out = run("alice-session", ["room", "say", "design", "ship it after the review"], ALICE()).stdout;
  assert.match(out, /looks fine to me/, "unread messages are printed before sending");
  const log = JSON.parse(run("alice-session", ["room", "log", "team/design", "--json"]).stdout);
  assert.equal(log.channel, "team");
  assert.equal(log.room, "design");
  assert.equal(log.closed, false);
  assert.equal(log.messages.at(-1).onBehalf, undefined);
  assert.equal(log.messages.at(-1).from, "alice");
  assert.deepEqual(log.members.map((m) => [m.name, m.kind]).sort(), [["alice", "channel"], ["bob", "guest"]]);
  assert.equal(log.gapBefore, null);
  assert.equal(log.next, log.messages.at(-1).seq + 1);
  assert.ok(!("you" in log));
  const later = JSON.parse(run("x", ["room", "log", "team/design", "--json", "--after", String(log.next - 1)]).stdout);
  assert.equal(later.messages.length, 0, "--after reads only what is newer");
});

test("rooms --json lists memberships on this machine without tokens", async () => {
  const list = JSON.parse(run("anyone", ["rooms", "--json"]).stdout);
  assert.deepEqual(list.map((m) => [m.session, m.member, m.kind]).sort(), [["alice-session", "alice", "channel"], ["bob-session", "bob", "guest"]]);
  assert.ok(list.every((m) => !("token" in m)));
});

test("pause voids wakes already issued and refuses messages; resume does not bring them back", async () => {
  const before = codexCalls().length;
  run("alice-session", ["room", "say", "design", "--wake", "bob", "one more thing"], ALICE());
  // Within the waker's 2-second batching window, a local tool presses stop.
  const paused = JSON.parse(run("tool", ["room", "pause", "team/design", "--json"]).stdout);
  assert.equal(paused.paused, true);
  await sleep(4000);
  assert.equal(codexCalls().length, before, "a wake issued before the pause is void");
  assert.match(run("alice-session", ["room", "say", "design", "anything"], ALICE()).stderr, /is paused/);
  const resumed = JSON.parse(run("tool", ["room", "resume", "team/design", "--json"]).stdout);
  assert.equal(resumed.paused, false);
  assert.ok(resumed.epoch > paused.epoch);
  await sleep(3000);
  assert.equal(codexCalls().length, before, "still void after resuming");
  // A wake that had already reached the session before the pause is refused when acted on.
  const stale = run("bob-session", ["room", "read", "team/design", "--epoch", wakeEpoch], { CCIM_HOST: "codex" });
  assert.match(stale.stdout, /out of date/);
  assert.ok(!stale.stdout.includes("one more thing"), "no text for a stale wake");
  assert.match(JSON.parse(run("tool", ["room", "pause", "team/nope", "--json"]).stderr || "{}").error || run("tool", ["room", "pause", "team/nope", "--json"]).stderr, /not_a_member/);
});

test("the room counts its own no-human streak; a typed prompt in a member session resets it", async () => {
  run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" });
  const hook = (session, prompt, extra) => run(session, ["hook", "prompt", "--client", extra?.CCIM_HOST || "claude"], extra, JSON.stringify({ session_id: session, prompt }));
  hook("bob-session", "[ccim] you were called in room \"design\"", { CCIM_HOST: "codex" });
  assert.match(hook("alice-session", "let's continue", ALICE()).stdout, /to everyone in the channel/, "the typed turn carries the waiting channel message");
  assert.equal(run("alice-session", ["room", "say", "design", "after a human typed"], ALICE()).status, 0);
});

test("leaving and closing", async () => {
  assert.match(run("bob-session", ["room", "leave", "design"], { CCIM_HOST: "codex" }).stdout, /left room "design"\./);
  assert.match(run("bob-session", ["room", "read", "design"], { CCIM_HOST: "codex" }).stderr, /not in room/);
  assert.match(run("alice-session", ["room", "close", "design"], ALICE()).stdout, /closed room "design"/);
  assert.equal(existsSync(join(HOME, "rooms", "alice-session.json")), false, "no rooms left, no file left");
  // Reopening the same name starts afresh: no record, a new epoch, old members gone.
  assert.equal(run("alice-session", ["room", "open", "design"], ALICE()).status, 0);
  const log = JSON.parse(run("alice-session", ["room", "log", "team/design", "--json"]).stdout);
  assert.equal(log.messages.length, 0);
  assert.deepEqual(log.members.map((m) => m.name), ["alice"]);
  // The last member leaving closes it.
  assert.match(run("alice-session", ["room", "leave", "design"], ALICE()).stdout, /it is closed/);
  assert.equal(JSON.parse(run("x", ["rooms", "--json"]).stdout).length, 0);
});

test("the channel itself is unchanged", async () => {
  assert.match(run("alice-session", ["inbox"], ALICE()).stdout, /no new messages/, "handed over once, by the prompt hook");
  assert.match(run("alice-session", ["show"], ALICE()).stdout, /to everyone in the channel/);
});
