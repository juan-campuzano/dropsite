import { describe } from "vitest";
import { config } from "./config.js";

/**
 * Criteria that need non-default settings run against a deployment started
 * with that profile's settings. run-conformance.sh starts the server once per
 * profile and runs the suite with CONFORMANCE_PROFILE set.
 */
export const PROFILES = {
  default: { DROPSITE_RESERVED_NAMES: "medium" },
  tight: {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_NAME_COOLDOWN_DAYS: "0",
    DROPSITE_DEPLOY_TTL_SECONDS: "5",
    DROPSITE_RATE_DEPLOYS_PER_HOUR: "3",
    DROPSITE_RATE_CLAIMS_PER_HOUR: "2",
    DROPSITE_MAX_FILE_BYTES: "1024",
  },
  // M1-NAME-008 and M1-OWN-006 make 21 claims in an hour, over the default
  // claim rate limit of 20; the criteria run with this raised limit.
  "many-claims": {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_RATE_CLAIMS_PER_HOUR: "100",
  },
  // M2-SDK-009 waits for a site token to come near its expiry.
  "short-tokens": {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_SITE_TOKEN_SECONDS: "20",
  },
  // M2-DB-011 to 013 and the byte quota of M2-FILES-005.
  small: {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_MAX_DOCUMENTS_PER_SITE: "5",
    DROPSITE_MAX_COLLECTIONS_PER_SITE: "2",
    DROPSITE_RATE_WRITES_PER_MINUTE: "5",
    DROPSITE_MAX_SITE_UPLOAD_BYTES: "1000",
  },
  // M2-ACCT-011 and the file-count quota of M2-FILES-005.
  publishing: {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_PUBLISHERS: "all",
    DROPSITE_MAX_FILES_PER_SITE: "1",
  },
  // M2-ACCT-002.
  closed: {
    DROPSITE_RESERVED_NAMES: "medium",
    DROPSITE_SIGNUP: "closed",
  },
  // M4-AI-004: no AI provider configured.
  "ai-off": { DROPSITE_RESERVED_NAMES: "medium" },
  // M4-AI-006 uses up the instance's AI budget for the day.
  "ai-budget": { DROPSITE_RESERVED_NAMES: "medium" },
  // The criteria only a real AWS deployment has (test/aws-live.test.ts).
  live: { DROPSITE_RESERVED_NAMES: "medium" },
  // Criteria that use up per-client-IP limits nobody can configure (device
  // flow starts, failed sign-ins), kept in the registry across restarts.
  // conformance.sh runs this profile last.
  limits: { DROPSITE_RESERVED_NAMES: "medium" },
} as const satisfies Record<string, Record<string, string>>;

export type Profile = keyof typeof PROFILES;

/** A describe block that runs only when the deployment has `profile`'s settings. */
export function describeProfile(
  profile: Profile,
  name: string,
  fn: () => void,
): void {
  describe.runIf(config.profile === profile)(`[${profile}] ${name}`, fn);
}
