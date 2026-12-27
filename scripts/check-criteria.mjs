#!/usr/bin/env node
// Checks the milestones' first exit criterion: every acceptance criterion in
// spec/milestone-{1,2,3,4}/acceptance.md has a test whose title starts with its
// ID. Searches test files (*.test.ts and Dart *_test.dart) in packages/, apps/
// and deploy/aws, and the steps of the scripts in deploy/docker and
// deploy/aws.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const MILESTONES = ["milestone-1", "milestone-2", "milestone-3", "milestone-4"];
// Criteria whose test lands with a later issue. Empty this list as they land.
const PENDING = new Map(
  Object.entries({
    "#85": ["M4-AI-013", "M4-CLI-001"],
    "#86": ["M4-AI-015", "M4-AI-016"],
    "#87": [...range("M4-RT", 1, 10), "M4-CLI-002", "M4-CLI-003"],
    "#88": range("M4-RT", 11, 13),
    "#89": [...range("M4-APPAUTH", 1, 5), ...range("M4-ZIP", 1, 6)],
    "#90": range("M4-APP", 1, 2),
    "#91": range("M4-APP", 3, 8),
  }).flatMap(([issue, list]) => list.map((id) => [id, issue])),
);

function range(area, from, to) {
  return Array.from(
    { length: to - from + 1 },
    (_, i) => `${area}-${String(from + i).padStart(3, "0")}`,
  );
}

const ids = MILESTONES.flatMap((m) =>
  [
    ...readFileSync(join(root, `spec/${m}/acceptance.md`), "utf8").matchAll(
      /\*\*(M\d-[A-Z-]+-\d{3})\*\*/g,
    ),
  ].map((match) => match[1]),
);

const sources = ["deploy/docker", "deploy/aws"].flatMap((dir) =>
  readdirSync(join(root, dir))
    .filter((name) => name.endsWith(".sh"))
    .map((name) => join(root, dir, name)),
);
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/(\.test\.ts|_test\.dart)$/.test(entry.name)) sources.push(path);
  }
}
walk(join(root, "packages"));
walk(join(root, "apps"));
walk(join(root, "deploy/aws/test"));

const covered = new Map();
for (const file of sources) {
  const text = readFileSync(file, "utf8");
  // A test or describe title, or a script step, that starts with the ID
  // ("M2-X-001 ..."), or names several ("M2-X-001, M2-X-002 and M2-X-003 ...").
  for (const m of text.matchAll(
    /(?:test\(|test\.(?:skipIf|runIf)\([^)]*\)\(|describe\(|step )\s*["'`]((?:M\d-[A-Z-]+-\d{3}(?: and |, )?)+)/g,
  )) {
    for (const id of m[1].match(/M\d-[A-Z-]+-\d{3}/g)) {
      if (!covered.has(id)) covered.set(id, new Set());
      covered.get(id).add(relative(root, file));
    }
  }
}

let failed = false;
for (const milestone of MILESTONES) {
  const prefix = `M${milestone.at(-1)}-`;
  const own = ids.filter((id) => id.startsWith(prefix));
  const missing = own.filter((id) => !covered.has(id) && !PENDING.has(id));
  const pending = own.filter((id) => !covered.has(id) && PENDING.has(id));
  console.log(
    `${milestone}: ${own.length - missing.length - pending.length} of ${own.length} acceptance criteria have a test.`,
  );
  for (const id of pending)
    console.log(`  pending: ${id} (${PENDING.get(id)})`);
  if (missing.length > 0) {
    console.error(`  missing: ${missing.join(", ")}`);
    failed = true;
  }
}
for (const id of PENDING.keys()) {
  if (covered.has(id)) {
    console.error(`${id} has a test now: remove it from PENDING.`);
    failed = true;
  }
}
if (failed) process.exit(1);
