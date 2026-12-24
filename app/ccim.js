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
  (err) => {
    if (cmd === "hook") process.exit(0);
    // Inside a sandbox (Codex runs a model's commands in one) ~/.ccim can be read but not written.
    if (["EPERM", "EACCES", "EROFS"].includes(err.code)) die(`this command needs to write ccim's files (${err.path || "~/.ccim"}), which this environment does not allow (a sandbox?). New messages are attached to this session's turns by ccim's hook; to send or join, run ccim where it can write.`);
    die(err.message);
  },
);
