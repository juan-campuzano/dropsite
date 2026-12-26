import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { config } from "./config.js";

export interface TestUser {
  id: string;
  name: string;
  email: string;
  token: string;
}

const run = (args: string, input?: string) =>
  execSync(`${config.admin} ${args}`, {
    encoding: "utf8",
    ...(input === undefined
      ? { stdio: ["ignore", "pipe", "pipe"] as const }
      : { input, stdio: ["pipe", "pipe", "pipe"] as const }),
  }).trim();
const runId = randomBytes(3).toString("hex");
let counter = 0;

/**
 * A new user with a new token, through the operator's admin commands. With
 * `password`, the user can also sign in with it in a browser.
 */
export function newUser(name = "User", password?: string): TestUser {
  const email = `${name.toLowerCase()}-${runId}-${++counter}@example.com`;
  const id =
    password === undefined
      ? run(`users create --email ${email} --name ${name}`)
      : run(
          `users create --email ${email} --name ${name} --password-stdin`,
          `${password}\n`,
        );
  const token = run(`tokens create --email ${email} --label conformance`);
  return { id, name, email, token };
}

/** Revokes every token of the user (M1-AUTH-003). */
export function revokeTokens(user: TestUser): void {
  const lines = run(`tokens list --email ${user.email}`).split("\n").slice(1);
  for (const line of lines) run(`tokens revoke ${line.split(/\s+/)[0]}`);
}

/** A site name unique to this run. */
export const uniqueName = (prefix: string) => `${prefix}-${runId}-${++counter}`;
