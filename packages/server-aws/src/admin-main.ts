/**
 * `dropsite-server` for an AWS deployment. It runs on the operator's machine
 * against the database's direct endpoint, as the owner
 * (spec/milestone-3/api.md#admin-commands). `deploy/aws/admin.sh` sets the
 * environment.
 */
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import {
  createBetterAuthAdapter,
  type BetterAuthAdapter,
} from "@dropsite/adapter-auth-better-auth";
import {
  createPool,
  createPostgresRegistry,
  createPostgresSiteLock,
  setupAppRole,
} from "@dropsite/adapter-db-postgres";
import { createStorageS3Adapter } from "@dropsite/adapter-storage-s3";
import { ADMIN_USAGE, runAdmin } from "@dropsite/server-node/src/admin.js";
import { edgeSessionKey } from "./app.js";
import { awsStores } from "./aws-stores.js";
import { required } from "./settings.js";

const USAGE = `${ADMIN_USAGE.replace(
  "  serve                                   Start the API server (default)\n",
  `  migrate                                 Apply the database migrations
  setup-role                              Create the API's database role (DROPSITE_APP_PASSWORD)
  sites sync                              Rebuild the edge entries from the database
`,
)}`;

async function readFirstLine(): Promise<string> {
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) return line;
  return "";
}

async function main(argv: string[]): Promise<number> {
  const [command, subcommand] = argv;
  if (!command || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return command ? 0 : 2;
  }
  const env = process.env;
  const connectionString = required(env, "DATABASE_URL");

  if (command === "setup-role") {
    await setupAppRole({
      connectionString,
      password: required(env, "DROPSITE_APP_PASSWORD"),
    });
    process.stdout.write("The role dropsite_app is set up.\n");
    return 0;
  }

  const registry = createPostgresRegistry({ connectionString });
  const pool = createPool({ connectionString, max: 2 });
  try {
    if (command === "migrate") {
      await registry.migrate();
      process.stdout.write("The database is up to date.\n");
      return 0;
    }
    if (command === "sites" && subcommand === "sync") {
      const lock = createPostgresSiteLock({ connectionString });
      try {
        const storage = createStorageS3Adapter({
          ...awsStores(env),
          sessionKey: edgeSessionKey(required(env, "DROPSITE_AUTH_SECRET")),
        });
        const sites = await registry.listSiteVisibilities();
        await storage.sync({
          names: sites.map((s) => s.name),
          getSite: (name) => registry.getSite(name),
          lock: lock.run,
        });
        process.stdout.write(`Synced ${sites.length} sites.\n`);
        return 0;
      } finally {
        await lock.close();
      }
    }
    // Users and tokens: nothing these commands do is signed.
    const auth: BetterAuthAdapter = createBetterAuthAdapter({
      pool,
      config: {
        apiOrigin: required(env, "DROPSITE_API_ORIGIN"),
        authSecret: randomBytes(32).toString("hex"),
        signup: "closed",
        oauth: { github: null, google: null },
        mail: null,
      },
    });
    return await runAdmin(
      argv,
      { registry, auth },
      {
        stdout: (t) => process.stdout.write(t),
        stderr: (t) => process.stderr.write(t),
        readLine: readFirstLine,
      },
    );
  } finally {
    await registry.close();
    await pool.end();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `dropsite-server: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
