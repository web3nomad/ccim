#!/usr/bin/env node
"use strict";
// ccim: messages between Claude Code and Codex sessions, on one machine or many. See lib/ for the parts.
const { die } = require("./lib/base");
const { commands, USAGE } = require("./lib/commands");

const [cmd, ...args] = process.argv.slice(2);
if (!commands[cmd]) {
  console.log(USAGE);
  process.exit(cmd && !["help", "--help", "-h"].includes(cmd) ? 1 : 0);
}
Promise.resolve(commands[cmd](args)).then(
  () => { if (!(cmd === "daemon" && args[0] === "run")) process.exit(0); },
  (err) => (cmd === "hook" ? process.exit(0) : die(err.message)),
);
