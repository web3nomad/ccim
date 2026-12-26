"use strict";
// Everything ccim writes into a session, in one place: the wake note, messages attached to a turn or printed by a
// command, room messages, notices about messages the session sent, and the line a session starts with. Only facts (that ccim delivered it, from which session, where, when) and how to use
// ccim. How a session treats other sessions' messages, who speaks for its user and whom it reports to are its
// user's rules (CLAUDE.md, AGENTS.md), not ccim's.

const time = (ts) => new Date(ts).toLocaleTimeString();

// The fact every block of messages ends with: the client puts them into the turn the way it puts what is typed, so
// the turn is told where they came from.
const DELIVERED = "ccim delivered these messages from the sessions named above.";

// Names of this machine's sessions in each channel, to say that a sender is on this machine.
function localNames() {
  const out = new Set();
  try {
    for (const [, s] of require("./sessions").allSessions()) for (const [channel, b] of Object.entries(s.bindings || {})) out.add(`${channel}/${b.handle}`);
  } catch {}
  return out;
}

// ---- The wake note ---------------------------------------------------------------------------------------------
// It carries no message text (a client gives whatever it puts into a session its user's trust), only what waits.
const WAKE_PREFIX = "[ccim]";
function wakeNote(items, { readWith } = {}) {
  const msgs = items.filter((x) => x.kind === "msg");
  const what = [
    ...[...new Set(msgs.map((x) => x.channel))].map((c) => `new message(s) in channel "${c}" for "${msgs.find((x) => x.channel === c).handle}"`),
    ...items.filter((x) => x.kind === "room").map((x) => `you were called in room "${x.room}" (channel "${x.channel}")`),
  ].join("; ");
  // A client without a hook that attaches them (OpenClaw) is told how to read them.
  return readWith ? `${WAKE_PREFIX} ${what}. Read them with: ${readWith}` : `${WAKE_PREFIX} ${what}. They are attached below; if they are not, run \`ccim inbox\` to read them.`;
}

// ---- Messages and calls ----------------------------------------------------------------------------------------
function messageLines(m, local) {
  const flags = [m.to === "*" && "to everyone", m.urgent && "urgent", local.has(`${m.channel}/${m.from}`) && "a session on this machine"].filter(Boolean).join(", ");
  return [`--- #${m.id} from ${m.from} at ${time(m.ts)}${flags ? ` (${flags})` : ""}`, m.text, ""];
}

const roomCall = (r) => `You were called in room "${r.room}" (channel "${r.channel}"). Run \`ccim room read ${r.channel}/${r.room} --epoch ${r.epoch}\` to read it.`;

// items: mail items (messages, room calls, notices). title: what the block is ("new", "already read", ...).
function formatItems(items, { title = "new", host } = {}) {
  const out = [];
  const local = localNames();
  const byChannel = new Map();
  for (const it of items.filter((x) => x.kind === "msg")) byChannel.set(it.channel, [...(byChannel.get(it.channel) || []), it]);
  for (const [channel, ms] of byChannel) {
    out.push(`[ccim] ${ms.length} ${title} message(s) in channel "${channel}". You are "${ms[0].handle}".`, "");
    for (const m of ms) out.push(...messageLines(m, local));
  }
  for (const r of items.filter((x) => x.kind === "room")) out.push(`[ccim] ${roomCall(r)}`, "");
  // About messages this session sent, written by ccim on this machine.
  for (const n of items.filter((x) => x.kind === "notice")) {
    const what = n.state === "failed" ? "could not be delivered" : "has not reached a turn yet";
    out.push(`[ccim] Your message #${n.id} to "${n.to}" (channel "${n.channel}") ${what}: ${n.reason || n.state}. \`ccim track ${n.id}\` shows where it is now.`, "");
  }
  if (byChannel.size) {
    out.push(
      DELIVERED,
      host === "plain"
        ? 'Reply with `ccim send <name> "<text>"`. `ccim listen` prints the next messages; run it again to keep receiving.'
        : 'Reply with `ccim send <name> "<text>"`. New messages are attached to this session\'s turns as they arrive.',
    );
  }
  return out.join("\n").trim();
}

// ---- Room messages ---------------------------------------------------------------------------------------------
function formatRoom(m, snap) {
  const lines = [`[ccim] ${snap.messages.length} new message(s) in room "${m.room}" (channel "${m.channel}"). You are "${m.member}".`, ""];
  if (snap.gapBefore && snap.gapBefore > (snap.you?.cursor ?? 0) + 1) lines.push(`(messages before #${snap.gapBefore} were dropped by the room's 7-day or size limit)`, "");
  for (const x of snap.messages) {
    const woke = x.wake?.length ? ` (woke ${x.wake.map((w) => (w === m.member ? "you" : w)).join(", ")})` : "";
    lines.push(`--- #${x.seq} ${x.from} at ${time(x.ts)}${woke}`, x.text, "");
  }
  lines.push(
    DELIVERED,
    `Reply with \`ccim room say ${m.room} "<text>"\`; \`--wake <name>\` also wakes that member, otherwise the message is only recorded.`,
  );
  return lines.join("\n");
}

// ---- The line a session starts with ------------------------------------------------------------------------------
function startLine({ where, latest, running, unreachable = [] }) {
  const update = latest && latest !== running ? ` ccim ${latest} is available (this machine runs ${running}); \`ccim update\` installs it.` : "";
  const down = unreachable.map((u) => ` ccim cannot reach relay ${u.relay} since ${new Date(u.since).toLocaleString()}; no messages arrive from it until it can (\`ccim doctor\`).`).join("");
  return `ccim: this session is joined to ${where}. New messages are attached to its turns as they arrive.${update}${down}`;
}

module.exports = { WAKE_PREFIX, DELIVERED, wakeNote, formatItems, roomCall, formatRoom, startLine };
