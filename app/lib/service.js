"use strict";
// Runs the daemon as a service of the operating system, so it starts with the user's login and restarts when it
// stops: a launchd agent on macOS, a systemd user unit on Linux. Elsewhere, or with CCIM_SERVICE=none (tests),
// there is no service and hooks start the daemon as before.
const { spawnSync } = require("child_process");
const { fs, os, path, HOME } = require("./base");

const kind = () => (process.env.CCIM_SERVICE === "none" ? null : process.platform === "darwin" ? "launchd" : process.platform === "linux" && spawnSync("systemctl", ["--user", "--version"], { encoding: "utf8" }).status === 0 ? "systemd" : null);
// One service per ccim home, so a second home (CCIM_HOME) never takes over the first one's.
const DEFAULT_HOME = path.join(os.homedir(), ".ccim");
const suffix = HOME === DEFAULT_HOME ? "" : `.${require("crypto").createHash("sha256").update(HOME).digest("hex").slice(0, 8)}`;
const LABEL = `com.web3nomad.ccim${suffix}`;
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const UNIT = `ccim${suffix}.service`;
const UNIT_FILE = path.join(os.homedir(), ".config", "systemd", "user", UNIT);
const uid = () => process.getuid?.() ?? 0;
const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", timeout: 15000 });
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const installed = () => { const k = kind(); return k === "launchd" ? fs.existsSync(PLIST) : k === "systemd" ? fs.existsSync(UNIT_FILE) : false; };

// Writes the service for `node <entry> daemon run --service` and (re)starts it. The PATH of the process that sets it
// up goes with it: the daemon runs `codex` and `claude`, which are often installed outside the system PATH.
function install(node, entry) {
  const k = kind();
  if (!k) return false;
  const env = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: os.homedir(), ...(HOME !== DEFAULT_HOME && { CCIM_HOME: HOME }) };
  const logFile = path.join(HOME, "log", "daemon.out");
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  if (k === "launchd") {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${[node, entry, "daemon", "run", "--service"].map((a) => `<string>${esc(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k2, v]) => `<key>${k2}</key><string>${esc(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`;
    const same = fs.existsSync(PLIST) && fs.readFileSync(PLIST, "utf8") === plist;
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    if (!same) fs.writeFileSync(PLIST, plist);
    const loaded = run("launchctl", ["print", `gui/${uid()}/${LABEL}`]).status === 0;
    if (loaded && !same) run("launchctl", ["bootout", `gui/${uid()}/${LABEL}`]);
    if (!loaded || !same) run("launchctl", ["bootstrap", `gui/${uid()}`, PLIST]);
    else run("launchctl", ["kickstart", "-k", `gui/${uid()}/${LABEL}`]);
    return true;
  }
  const unit = `[Unit]
Description=ccim daemon

[Service]
ExecStart=${[node, entry, "daemon", "run", "--service"].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}
${Object.entries(env).map(([k2, v]) => `Environment="${k2}=${v}"`).join("\n")}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
  fs.mkdirSync(path.dirname(UNIT_FILE), { recursive: true });
  fs.writeFileSync(UNIT_FILE, unit);
  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", UNIT]);
  run("systemctl", ["--user", "restart", UNIT]);
  return true;
}

// Restarts the service's daemon (it then runs whatever ccim is installed). False when there is no service.
function restart() {
  if (!installed()) return false;
  const k = kind();
  const r = k === "launchd" ? run("launchctl", ["kickstart", "-k", `gui/${uid()}/${LABEL}`]) : run("systemctl", ["--user", "restart", UNIT]);
  if (r.status === 0) return true;
  // Written but not loaded (a launchd agent from before a logout that did not come back): load it.
  if (k === "launchd") return run("launchctl", ["bootstrap", `gui/${uid()}`, PLIST]).status === 0;
  return false;
}

function status() {
  const k = kind();
  if (!k) return { kind: null };
  if (!installed()) return { kind: k, installed: false };
  if (k === "launchd") {
    const r = run("launchctl", ["print", `gui/${uid()}/${LABEL}`]);
    return { kind: k, installed: true, loaded: r.status === 0, pid: Number(r.stdout.match(/\bpid = (\d+)/)?.[1]) || null, file: PLIST };
  }
  const r = run("systemctl", ["--user", "is-active", UNIT]);
  return { kind: k, installed: true, loaded: r.stdout.trim() === "active", file: UNIT_FILE };
}

module.exports = { install, restart, status, installed, LABEL };
