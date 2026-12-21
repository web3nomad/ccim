#!/usr/bin/env node
// The ccim plugin's launcher. It runs the ccim program installed on this machine (~/.ccim/app/current), and installs
// it from the relay first when there is none. The program is updated with `ccim update`; this file seldom changes,
// so Codex, which asks again for every change to a plugin, is not asked at every ccim release.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const HOME = process.env.CCIM_HOME || path.join(os.homedir(), ".ccim");
const args = process.argv.slice(2);
// Hook files of plugin versions before 0.9 do not say which client runs them; the copy's location does.
if (args[0] === "hook" && !args.includes("--client")) args.push("--client", /[\\/]\.codex[\\/]/.test(__filename) ? "codex" : "claude");
const hook = args[0] === "hook";
const entry = process.env.CCIM_APP || path.join(HOME, "app", "current", "ccim.js");

function run() {
  process.argv = [process.argv[0], entry, ...args];
  require(entry);
}

async function install() {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(HOME, "config.json"), "utf8")); } catch {}
  const relays = [...new Set([process.env.CCIM_RELAY, config.relay, "https://ccim.web3nomad.com", "https://ccim-relay.web3nomad-eth.workers.dev"].filter(Boolean).map((r) => r.replace(/\/$/, "")))];
  const errors = [];
  for (const relay of relays) {
    try {
      const timeout = AbortSignal.timeout(hook ? 3000 : 20000);
      const m = await (await fetch(`${relay}/c/_client/manifest.json`, { signal: timeout })).json();
      if (!/^\d+\.\d+\.\d+$/.test(m.version || "")) throw new Error("bad manifest");
      const app = path.join(HOME, "app");
      const tmp = path.join(app, `.${m.version}.${process.pid}`);
      for (const f of m.files) {
        if (f.path.split("/").some((p) => p === ".." || p === "") || path.isAbsolute(f.path)) throw new Error(`bad path ${f.path}`);
        const text = await (await fetch(`${relay}/c/_client/${m.version}/${f.path}`, { signal: timeout })).text();
        if (crypto.createHash("sha256").update(text).digest("hex") !== f.sha256) throw new Error(`${f.path}: checksum does not match`);
        fs.mkdirSync(path.dirname(path.join(tmp, f.path)), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(tmp, f.path), text, { mode: 0o644 });
      }
      fs.rmSync(path.join(app, m.version), { recursive: true, force: true });
      fs.renameSync(tmp, path.join(app, m.version));
      const link = path.join(app, `.current.${process.pid}`);
      fs.symlinkSync(m.version, link);
      fs.renameSync(link, path.join(app, "current"));
      // The program sets itself up (service, older records) when it first runs a hook or `setup`.
      if (!hook) require("child_process").spawnSync(process.execPath, [entry, "setup", "--quiet"], { stdio: "inherit" });
      return;
    } catch (e) {
      errors.push(`${relay}: ${e.message}`);
    }
  }
  throw new Error(errors.join("; "));
}

if (fs.existsSync(entry)) run();
else {
  install().then(run, (e) => {
    if (hook) process.exit(0);
    console.error(`[ccim] could not install the ccim program: ${e.message}`);
    process.exit(1);
  });
}
