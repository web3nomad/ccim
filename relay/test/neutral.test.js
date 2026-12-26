// ccim is neutral infrastructure: what it writes into sessions states facts and how to use it. This checks the
// program, the plugin and the relay for a person's or deployment's name, and for rules about how to treat messages.
// No relay needed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const files = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  if (statSync(p).isDirectory()) return f === "node_modules" ? [] : files(p);
  return /\.(js|mjs|json|md)$/.test(f) && !f.endsWith(".gen.js") ? [p] : [];
});
const sources = [...files(join(ROOT, "app")), ...files(join(ROOT, "plugin")), ...files(join(ROOT, "relay", "src"))];

test("no person's or deployment's names in the program, the plugin or the relay", () => {
  for (const f of sources) {
    const text = readFileSync(f, "utf8");
    for (const name of [/\bXD\b/, /\bxd-sessions\b/, /\bxd-bridge\b/, /\bxd-m[15]-pro/]) assert.doesNotMatch(text, name, `${f} names ${name}`);
  }
});

test("what ccim writes into sessions holds no rules about how to treat messages", () => {
  const format = readFileSync(join(ROOT, "app", "lib", "format.js"), "utf8");
  for (const rule of [/not from your user/i, /do not (change|modify)/i, /speak(s)? for your user/i, /report to/i, /your user did not/i]) {
    assert.doesNotMatch(format, rule, `format.js: ${rule}`);
  }
});
