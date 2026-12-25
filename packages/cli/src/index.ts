#!/usr/bin/env node
/**
 * dropsite CLI (placeholder).
 *
 * Commands: login, init [name], deploy [folder], ls, rm <name>
 */
const commands = ["login", "init", "deploy", "ls", "rm"] as const;

const [command] = process.argv.slice(2);

if (!command || !commands.includes(command as (typeof commands)[number])) {
  console.log(`Usage: dropsite <${commands.join("|")}>`);
  process.exit(command ? 1 : 0);
}

console.error(`dropsite ${command}: not implemented yet`);
process.exit(1);
