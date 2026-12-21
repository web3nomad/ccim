# ccim: rules for anyone changing it

- One way in for messages. Only the daemon (`app/lib/daemon.js`) receives from the relay; it stores into `~/.ccim/mail/` and wakes the session; the UserPromptSubmit hook hands the messages over. Do not add a second receive or wake path (a per-session listener, a Stop-hook delivery, a command that reads the relay for a session the daemon serves). Fix the one path instead.
- Which sessions exist comes from Claude Code's and Codex's own records. Session ids that are not UUIDs were picked by a person (an OpenClaw agent, a script) and are never retired automatically (`claude agents`, Codex's state database), not from ccim's guesses.
- No compatibility code for older ccim versions in the program. Older homes are converted once by `setup` (`migrate` in `app/lib/install.js`), then the code for them is not needed.
- The plugin changes seldom: Codex asks the user to trust its hooks again after any change to the plugin's files. Behaviour belongs in `app/`; `plugin/bin/ccim` stays a copy of `app/launcher.js`.
- Tests run a real local relay and the real program: `cd relay && npm test`. They set `CCIM_SERVICE=none` and never touch `~/.ccim`, `~/.claude` or launchd.
- Upgrading a machine: docs/usage.md, section 升级. Every machine, including the maintainer's, upgrades that way.
