"use strict";
// Installing, updating and checking ccim on this machine.
//   app/<version>/   each installed version of the program; app/current -> the one that runs
//   installed.json   what `setup` last set up: version, node, when
//   latest.json      the newest version the relay offers, as the daemon last saw it
//   state.json       the layout of this ccim home; `setup` migrates older homes once
// The relay hands out the program (/c/_client/), so a machine installs and updates from the relay it uses.
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { fs, os, path, HOME, VERSION, DEFAULT_RELAY, CONFIG: CONFIG_FILE, readJson, writeJson, die, newer, loadConfig, alive, relayOf, relayToStore } = require("./base");
const service = require("./service");

const APP = path.join(HOME, "app");
const CURRENT = path.join(APP, "current");
const ENTRY = path.join(CURRENT, "ccim.js");
const INSTALLED = path.join(HOME, "installed.json");
const LATEST = path.join(HOME, "latest.json");
const STATE = path.join(HOME, "state.json");
const LAYOUT = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HERE = path.join(__dirname, "..");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const relays = () => [...new Set([process.env.CCIM_RELAY, loadConfig().relay, DEFAULT_RELAY].filter(Boolean).map((r) => r.replace(/\/$/, "")))];
// Running from app/<version>/ (an installed copy), not from a checkout of the repository.
// Real paths: ~/.ccim is often a symbolic link (into a dotfiles repository, or /var -> /private/var on macOS).
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const runsInstalled = () => real(HERE).startsWith(real(APP) + path.sep);

async function manifestFrom(relay, timeout = 10000) {
  const res = await fetch(`${relay}/c/_client/manifest.json`, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${relay}: ${res.status}`);
  const m = await res.json();
  if (!/^\d+\.\d+\.\d+$/.test(m.version || "") || !Array.isArray(m.files)) throw new Error(`${relay}: bad manifest`);
  return m;
}
async function latestManifest(timeout) {
  const errors = [];
  for (const relay of relays()) {
    try { return { relay, manifest: await manifestFrom(relay, timeout) }; } catch (e) { errors.push(e.message); }
  }
  throw new Error(`no relay answered (${errors.join("; ")})`);
}

// The daemon asks now and then, so hooks can say a newer ccim is out.
async function checkLatest() {
  const { manifest } = await latestManifest(10000);
  writeJson(LATEST, { version: manifest.version, checkedAt: Date.now() });
  return manifest.version;
}

// Downloads a version into app/<version>/, checking every file against the manifest, and makes it current.
async function install(relay, manifest) {
  const dir = path.join(APP, manifest.version);
  const ok = (d) => manifest.files.every((f) => { try { return sha256(fs.readFileSync(path.join(d, f.path), "utf8")) === f.sha256; } catch { return false; } });
  if (!ok(dir)) {
    const tmp = path.join(APP, `.${manifest.version}.${process.pid}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of manifest.files) {
      if (f.path.split("/").some((p) => p === ".." || p === "") || path.isAbsolute(f.path)) throw new Error(`bad path in manifest: ${f.path}`);
      const res = await fetch(`${relay}/c/_client/${manifest.version}/${f.path}`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`${f.path}: ${res.status}`);
      const text = await res.text();
      if (sha256(text) !== f.sha256) throw new Error(`${f.path}: checksum does not match`);
      fs.mkdirSync(path.dirname(path.join(tmp, f.path)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(tmp, f.path), text, { mode: f.path === "ccim.js" ? 0o755 : 0o644 });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  }
  const link = path.join(APP, `.current.${process.pid}`);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(manifest.version, link);
  fs.renameSync(link, CURRENT);
  // Keep the two newest versions besides the current one.
  const old = fs.readdirSync(APP).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && v !== manifest.version).sort((a, b) => (newer(a, b) ? -1 : 1));
  for (const v of old.slice(2)) fs.rmSync(path.join(APP, v), { recursive: true, force: true });
}

async function update(args) {
  const force = args.includes("--force");
  const { relay, manifest } = await latestManifest().catch((e) => die(`could not reach the relay: ${e.message}`));
  writeJson(LATEST, { version: manifest.version, checkedAt: Date.now() });
  const current = readJson(INSTALLED, null)?.version;
  if (!force && current && !newer(manifest.version, current)) return console.log(`[ccim] up to date: ${current}.`);
  // Right after a relay deploy, Cloudflare can serve the new manifest and the old files for a short while.
  for (let i = 0; ; i++) {
    try { await install(relay, manifest); break; } catch (e) {
      if (i >= 3) die(`update failed, nothing changed: ${e.message}`);
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  console.log(`[ccim] installed ${manifest.version}${current ? ` (was ${current})` : ""} from ${relay}.`);
  const r = spawnSync(process.execPath, [ENTRY, "setup"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status || 1);
}

// ---- setup -------------------------------------------------------------------------------------------------------
// What a newly installed version does once: migrate this ccim home, point older Claude Code plugin copies at the
// installed program, and (re)start the daemon as a service. Safe to run again.
async function setup(args = []) {
  const quiet = args.includes("--quiet");
  const say = (s) => quiet || console.log(s);
  if (!runsInstalled() && !args.includes("--here")) die(`setup runs from the installed program; run \`ccim update\` (this copy is ${HERE})`);
  const migrated = await migrate();
  if (migrated) say(`[ccim] moved this machine's ccim records to the new layout (${migrated}).`);
  const relinked = relinkPlugins();
  if (relinked) say(`[ccim] ${relinked} older Claude Code plugin cop${relinked === 1 ? "y now runs" : "ies now run"} this ccim.`);
  const entry = runsInstalled() ? ENTRY : path.join(HERE, "ccim.js");
  const svc = service.install(process.execPath, entry);
  if (!svc) require("./daemon").ensureDaemon();
  else stopOtherDaemon();
  writeJson(INSTALLED, { version: VERSION, node: process.execPath, at: Date.now() });
  const kind = service.status().kind;
  if (!svc && kind) console.error(`[ccim] the ${kind} service did not start; the daemon was started directly for now. Run \`ccim doctor\`.`);
  say(`[ccim] ccim ${VERSION} is set up; the daemon ${svc ? `runs as a ${kind} service and starts with your login` : kind ? "runs without its service" : "is started by the hooks"}.`);
}

// A daemon that is not the service's (started by a hook of an older ccim) stops; the service's daemon takes over.
function stopOtherDaemon() {
  const d = readJson(path.join(HOME, "daemon.json"), null);
  if (d && !d.service && alive(d.pid)) try { process.kill(d.pid); } catch {}
}

// On every hook start: set up again when the installed version changed or the node it runs on is gone.
function setupIfNeeded() {
  if (!runsInstalled()) return;
  const i = readJson(INSTALLED, null);
  if (i?.version === VERSION && i.node && fs.existsSync(i.node)) return;
  spawnSync(process.execPath, [ENTRY, "setup", "--quiet"], { stdio: "ignore", timeout: 20000 });
}

// Claude Code keeps a copy of every plugin version a session loaded, and a running session keeps using its copy's
// hooks. Replacing the program in older copies with the launcher makes those sessions run this ccim from their next
// hook on. Codex's copies are left alone: Codex would see changed contents and stop running their hooks.
function relinkPlugins() {
  const launcher = fs.readFileSync(path.join(HERE, "launcher.js"), "utf8");
  const root = path.join(process.env.CCIM_CLAUDE_DIR || path.join(os.homedir(), ".claude"), "plugins", "cache");
  let n = 0;
  for (const market of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, market, "ccim");
    for (const v of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const bin = path.join(dir, v, "bin", "ccim");
      if (!fs.existsSync(bin) || fs.readFileSync(bin, "utf8") === launcher) continue;
      fs.writeFileSync(`${bin}.tmp`, launcher, { mode: 0o755 });
      fs.renameSync(`${bin}.tmp`, bin);
      n++;
    }
  }
  return n;
}

// ---- migrate -----------------------------------------------------------------------------------------------------
// Homes written by ccim 0.8 and earlier: session files of older formats with copies of their bindings in bindings/,
// read messages in read/, and waker processes of 0.6 that each session ran for itself. Homes of 0.9.0-0.9.5 (layout
// 3): Claude Code session files without their kind, and the spawn/ folder of `ccim spawn`. Homes of 0.9.6-0.9.8
// (layout 4): every binding and room membership with its own copy of the relay address.
async function migrate() {
  if ((readJson(STATE, {}).layout || 0) >= LAYOUT) return null;
  const { saveSession } = require("./sessions");
  const { claudeAgents } = require("./clients");
  const mail = require("./mail");
  const done = [];
  const sdir = path.join(HOME, "sessions");
  const agents = new Map((claudeAgents() || []).map((a) => [a.sessionId, a]));
  let n = 0;
  for (const f of fs.existsSync(sdir) ? fs.readdirSync(sdir).filter((x) => x.endsWith(".json")) : []) {
    const sid = f.slice(0, -5);
    const raw = readJson(path.join(sdir, f), null);
    if (!raw || raw.v === 3) continue;
    const bindings = { ...readJson(path.join(HOME, "bindings", f), {}), ...(raw.bindings || {}) };
    if (raw.channel && raw.token && !bindings[raw.channel]) bindings[raw.channel] = { relay: raw.relay, handle: raw.handle, token: raw.token };
    // Files of old versions do not always record the client. Claude Code and Codex sessions have UUID ids; any
    // other id is one a person picked for a plain CLI (an OpenClaw agent, a script), which ccim never retires.
    const host = raw.host || (UUID.test(sid) ? "claude" : "plain");
    // A Claude Code session's name: recorded, else as `claude agents` lists it, else (files from before names were
    // recorded) the name it joined a channel under by hand, so the session can take it back after a restart. A file
    // whose client was only guessed gets no guessed name: a named session that is gone gives up all its names.
    const byHand = Object.values(bindings).find((b) => !b.auto)?.handle;
    const name = raw.name || (host !== "claude" ? undefined : agents.get(sid)?.name || (raw.host ? byHand : undefined));
    saveSession(sid, { host, name, cwd: raw.cwd, inbox: raw.inbox || null, seenAt: raw.seenAt || 0, autoOff: !!raw.autoOff, bindings });
    n++;
  }
  if (n) done.push(`${n} session file(s)`);
  // Read messages, for `ccim show`.
  const rdir = path.join(HOME, "read");
  let r = 0;
  for (const f of fs.existsSync(rdir) ? fs.readdirSync(rdir).filter((x) => x.endsWith(".jsonl")) : []) {
    const sid = f.slice(0, -6);
    for (const line of fs.readFileSync(path.join(rdir, f), "utf8").split("\n").filter(Boolean)) {
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const it = { kind: "msg", channel: m.channel, handle: m.handle, id: m.id, from: m.from, to: m.to, urgent: !!m.urgent, ts: m.ts, text: m.text };
      if (!it.channel || !it.id || !mail.store(sid, it)) continue;
      const [taken] = mail.take(sid, mail.pending(sid).filter((x) => x.channel === it.channel && x.id === it.id));
      if (taken) {
        const cur = path.join(HOME, "mail", sid, "cur", taken.name);
        fs.utimesSync(cur, new Date(m.readAt), new Date(m.readAt));
        fs.rmSync(path.join(HOME, "mail", sid, "ack", `${it.channel}.${it.id}`), { force: true });
        r++;
      }
    }
  }
  if (r) done.push(`${r} read message(s)`);
  fs.rmSync(path.join(HOME, "bindings"), { recursive: true, force: true });
  fs.rmSync(rdir, { recursive: true, force: true });
  // Per-session wakers of ccim 0.6 would deliver the same messages again.
  const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout || "";
  let w = 0;
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (m && /\bccim (wake|listen|room-wake)\b/.test(m[2]) && Number(m[1]) !== process.pid) { try { process.kill(Number(m[1])); w++; } catch {} }
  }
  if (w) done.push(`stopped ${w} waker(s) of ccim 0.6`);
  // From now on the daemon decides from ccim's own records. Once, they take what the clients knew: each Claude Code
  // session's kind (a stopped background session can still be restarted by a message), and when each Codex thread
  // last ran (a thread whose hooks have not run since stays reachable).
  const { loadSession, allSessions } = require("./sessions");
  const { codexThreads } = require("./clients");
  const sessions = allSessions();
  const threads = codexThreads(sessions.filter(([, s]) => s.host === "codex").map(([sid]) => sid));
  let k = 0;
  for (const [sid, s] of sessions) {
    const fresh = loadSession(sid);
    if (s.host === "claude" && !s.kind && agents.size) fresh.kind = agents.has(sid) ? "background" : "terminal";
    else if (s.host === "codex" && threads.get(sid)) fresh.seenAt = Math.max(s.seenAt || 0, (threads.get(sid).updated_at || 0) * 1000);
    else continue;
    saveSession(sid, fresh);
    k++;
  }
  if (k) done.push(`${k} session record(s) completed from the clients' records`);
  fs.rmSync(path.join(HOME, "spawn"), { recursive: true, force: true });
  // Records on this machine's relay store no address any more. The default address ccim had until 0.9.8 is the same
  // relay as the default now; a machine that set it only took it from the old default or an invite of that time.
  const OLD_DEFAULT = "https://ccim-relay.web3nomad-eth.workers.dev";
  const config = readJson(CONFIG_FILE, null);
  if (config?.relay?.replace(/\/$/, "") === OLD_DEFAULT) { delete config.relay; writeJson(CONFIG_FILE, config); done.push("relay address set to the new default"); }
  const home = relayOf();
  const same = async (addr) => addr === home || (addr === OLD_DEFAULT && home === DEFAULT_RELAY) || !(await relayToStore(addr));
  const rooms = require("./rooms");
  let a = 0;
  // Saving writes no address for this machine's relay.
  for (const [sid] of allSessions()) {
    const s = loadSession(sid);
    for (const b of Object.values(s.bindings)) if (await same(b.relay)) b.relay = home;
    saveSession(sid, s);
    const r = rooms.loadRooms(sid);
    for (const m of r.memberships) if (await same(m.relay)) m.relay = home;
    if (r.memberships.length) rooms.saveRooms(sid, r);
    if (Object.keys(s.bindings).length || r.memberships.length) a++;
  }
  if (a) done.push(`${a} session record(s) use the relay address in config.json`);
  writeJson(STATE, { layout: LAYOUT, migratedAt: Date.now() });
  return done.join(", ") || "nothing to change";
}

// ---- doctor ------------------------------------------------------------------------------------------------------
async function doctor() {
  const lines = [];
  const ok = (good, text, fix) => lines.push(`${good ? "ok " : "!! "} ${text}${!good && fix ? `\n     -> ${fix}` : ""}`);
  const inst = readJson(INSTALLED, null);
  ok(runsInstalled() || !!inst, `program: ccim ${VERSION} (${HERE})`, "run `ccim update` to install it");
  const major = Number(process.versions.node.split(".")[0]);
  ok(major >= 22, `node ${process.versions.node} (${process.execPath})`, "ccim needs Node 22 or newer");
  let latest = null;
  try { latest = await latestManifest(8000); } catch (e) { ok(false, `relay: ${e.message}`, "check the network, or set the relay with CCIM_RELAY"); }
  if (latest) ok(!newer(latest.manifest.version, VERSION), `relay ${latest.relay}: offers ${latest.manifest.version}`, "run `ccim update`");
  const st = service.status();
  if (st.kind) ok(st.installed && st.loaded, `service (${st.kind}): ${st.installed ? (st.loaded ? "running" : "installed, not running") : "not installed"}`, "run `ccim update --force` to set it up again");
  else lines.push("--  service: none on this system; hooks start the daemon");
  const d = require("./daemon").running();
  ok(!!d && d.version === VERSION, d ? `daemon: pid ${d.pid}, ccim ${d.version}${d.service ? ", the service's" : ""}` : "daemon: not running", d ? "run `ccim daemon restart`" : "run `ccim daemon start`");
  for (const u of require("./daemon").unreachable()) ok(false, `relay ${u.relay}: the daemon cannot reach it since ${new Date(u.since).toLocaleString()}`, `check the network. If this machine reaches the relay at another address, set "relay" in ${path.join(HOME, "config.json")} to it`);
  const seen = readJson(path.join(HOME, "hooks-seen.json"), {});
  const ago = (t) => (t ? `${Math.round((Date.now() - t) / 60000)} min ago` : "never");
  lines.push(`--  hooks last ran: Claude Code ${ago(seen.claude)}, Codex ${ago(seen.codex)}`);
  const { allSessions } = require("./sessions");
  const { codexThreads } = require("./clients");
  const codex = allSessions().filter(([, s]) => s.host === "codex");
  const threads = codexThreads(codex.map(([sid]) => sid));
  const lastThread = Math.max(0, ...[...threads.values()].map((t) => (t.updated_at || 0) * 1000));
  if (lastThread && (!seen.codex || lastThread - seen.codex > 3600000)) ok(false, "Codex threads ran without ccim's hooks", "open Codex and approve ccim's hooks when it asks (needed once after installing the plugin)");
  const sessions = allSessions();
  lines.push(`--  sessions on this machine: ${sessions.length} (${sessions.filter(([, s]) => Object.keys(s.bindings).length).length} in a channel)`);
  console.log(lines.join("\n"));
}

module.exports = { update, setup, setupIfNeeded, checkLatest, doctor, migrate, install, latestManifest, ENTRY, APP, runsInstalled };
