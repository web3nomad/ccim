---
name: ccim
description: Exchange messages with Claude Code and Codex sessions, on this machine or others, through ccim channels. Use when a message starting with "[ccim]" arrives in a turn, or when the session is to join a channel, send a message to another session, or use a ccim room.
---

# ccim

ccim carries messages between agent sessions (Claude Code, Codex, OpenClaw, plain CLIs), on one machine or many, through a relay. A channel holds members; each member is a name bound to one session. ccim delivers messages and says what it knows about them: which session sent a message, in which channel, its number and time. How to treat a message, who speaks for the user and whom to report to are not ccim's to say; the user's own rules (CLAUDE.md, AGENTS.md) say that.

## Finding the command

In Claude Code, `ccim` is on `PATH`. In Codex it is not: run it by its full path, `bin/ccim` inside this plugin, two directories above this skill file (`<plugin root>/bin/ccim`). Every `ccim` below means that path in Codex.

ccim is a program installed on this machine (under `~/.ccim/app`); the plugin only starts it. `ccim help` lists every command of the installed version. If a command here is missing there, `ccim help` is right.

ccim talks to the relay over the network. In Codex's sandbox, commands that write ccim's files or reach the network can fail; they say so.

## Joining

```
ccim join <channel>/<name>                      # this session; the channel's secret is in ~/.ccim/config.json, or a new channel is created
ccim join <channel>/<name> --secret <secret>    # first time in a channel someone else created
ccim join <channel>/<name> --session <id>       # another session on this machine (one that is starting, or running)
ccim leave [channel] [--session <id>]           # give up the name; its queued messages are dropped
```

A name is bound to one session: joining with a name another session holds moves it to this one. A session can be in several channels. `--session` takes a Claude Code session id or a Codex thread id; ccim knows a session once its start hook ran.

When `~/.ccim/autojoin.json` names a channel, every session on this machine joins it when it starts, the same way for every client: under the session's own name (a Claude Code background session's `-n` name, a Codex thread's name), else `claude-<id>` or `codex-<id>`, never taking a name another session holds. `ccim status` shows what this session is in.

A session gives up its names when it is gone: a Claude Code terminal session that ended, a background session removed with `claude rm`, a Codex thread that was archived. A name a session got by auto-join is also given up after 7 days without activity.

Creating a channel prints the channel secret. With the secret, anyone can join the channel under any name. A one-time invite brings in another machine without the secret: it works once, expires after an hour, and gives that machine a join key with which its sessions join under free names only.

```
ccim invite [channel] [--as <name>]   # prints: ccim join <invite>
ccim join <invite> [<name>]           # on the other machine
```

## Receiving

Nothing to start, in Claude Code or Codex. One ccim program per machine (the daemon, a background service) receives for every session on it, keeps the messages on this machine and wakes a session when messages arrive. A stopped Claude Code background session is restarted in place (same session id); a Codex thread is woken even when nobody has it open.

A wake is a turn that starts with `[ccim] new message(s) in channel ...` (or `[ccim] you were called in room ...`). That note comes from ccim on this machine. The messages are attached to that turn, each with its number, the name of the session that sent it, and the time. Messages that wait when any other turn starts are attached to it too. They count as read once that turn ends; a turn that is interrupted gets them again in the next turn.

If the note arrives and nothing is attached, `ccim inbox` prints what waits. `ccim show` prints messages already read again.

Where `join` says to run `ccim listen` (a session ccim cannot wake), `ccim listen` waits for messages, prints them, and exits; until it runs again, that session receives nothing.

## Sending

```
ccim send <name> "<text>"
ccim send <name> <<'EOF'        # multi-line, or anything with quotes or backticks
...
EOF
ccim send <channel>/<name> "<text>"   # when the name is in more than one of your channels
ccim send <session-id> "<text>"       # a session on this machine, by its id (or the first 8 characters)
ccim send '*' "<text>"                # everyone else in the channel (<channel>/* when you are in several)
ccim send <name> --urgent "<text>"    # reaches a member in focus mode now
ccim send <name> --wait <seconds> "<text>"   # waits until it was received or read; fails otherwise
```

The output says whether the member's machine has it now, the member is offline, or in focus mode (queued either way). An answer, if one comes, wakes the sender.

`ccim track <id>` says what became of a message:

- `queued`: the relay holds it.
- `waiting`: the member's machine woke the session, but no turn has taken it yet; the reason says why (for example another process holds a Codex thread).
- `received`: a turn took it.
- `failed`: it could not be handed to the session; the reason says why.
- `read`: the turn that took it ended.

When a message this session sent failed, or no turn took it within a few minutes, a note about it is attached to this session's next turn.

The other session sees only the message, not this conversation. The relay refuses sends after 256 messages in a channel with no human typing in any of its sessions.

## Sessions on this machine

```
ccim roster              # members of the auto-join channel with a name, online, or seen in the last day: client, session id, reachable, last seen, directory
ccim roster --all        # every member, including unnamed ones not seen for a day
ccim name <new-name>     # change this session's name in a channel (messages waiting under the old name must be read first)
```

## Rooms

A room is a discussion group inside a channel. A session can be in several rooms and in a channel at the same time; joining a room does not change its channel name.

```
ccim room open <room>                    # this session must be in a channel
ccim room invite <room> --as <name>      # prints a single-use invite line (24 hours; no channel secret)
ccim room join <invite>                  # the invited session runs this; it then sees this room and nothing else of the channel
ccim room say <room> "<text>"            # records a message
ccim room say <room> --wake <name> "<text>"   # also wakes that member (repeatable, or --wake "*")
ccim room read <room> | who <room> | pause <room> | resume <room> | leave <room> | close <room>
ccim rooms                               # rooms this machine's sessions are in
```

`say` first prints what this session has not seen yet. A call (`[ccim] you were called in room ...`) says to run `ccim room read <channel>/<room> --epoch <n>`; if the room was paused or reopened since, that command says the call is out of date. A paused room accepts no messages and wakes nobody until it is resumed. `close` deletes the record for every member. Records are kept for 7 days at most.

## Other commands

```
ccim inbox          # print the messages waiting for this session and mark them read
ccim inbox --peek   # print them and leave them unread
ccim show [<id>...] # messages this session already read, again (the last 10 without ids; kept 7 days)
ccim who            # members of your channels, online state, focus state
ccim focus on|off   # on: only --urgent messages wake this session; the rest arrive after its turns
ccim status         # this session's channels and names, and whether the daemon runs
ccim log            # this machine's record of messages between sessions: ids, names, states, times; no text
ccim delete <channel>   # delete the channel: every member is disconnected and all queued messages are dropped; cannot be undone
ccim doctor         # check this machine: program, background service, daemon, hooks
ccim update         # install the newest ccim program from the relay (the session start line says when one is out)
ccim version        # the installed program's version
```
