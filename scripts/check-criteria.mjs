#!/usr/bin/env node
// Checks milestone 1 exit criterion 1: every acceptance criterion in
// spec/milestone-1/acceptance.md has a test whose title starts with its ID.
// Searches test files (*.test.ts) and deploy/docker/smoke-test.sh.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const ids = [
  ...readFileSync(
    join(root, "spec/milestone-1/acceptance.md"),
    "utf8",
  ).matchAll(/\*\*(M1-[A-Z-]+-\d{3})\*\*/g),
].map((m) => m[1]);

const sources = [join(root, "deploy/docker/smoke-test.sh")];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".test.ts")) sources.push(path);
  }
})(join(root, "packages"));

const covered = new Map();
for (const file of sources) {
  const text = readFileSync(file, "utf8");
  // A test title or a smoke-test step that starts with the ID ("M1-X-001 ..."), or names
  // a pair ("M1-X-004 and M1-X-005 ...").
  for (const m of text.matchAll(
    /(?:test\(|step )["'`]((?:M1-[A-Z-]+-\d{3}(?: and |, )?)+)/g,
  )) {
    for (const id of m[1].match(/M1-[A-Z-]+-\d{3}/g)) {
      if (!covered.has(id)) covered.set(id, new Set());
      covered.get(id).add(relative(root, file));
    }
  }
}

const missing = ids.filter((id) => !covered.has(id));
console.log(
  `${ids.length - missing.length} of ${ids.length} acceptance criteria have a test.`,
);
if (missing.length > 0) {
  console.error(`Missing: ${missing.join(", ")}`);
  process.exit(1);
}
