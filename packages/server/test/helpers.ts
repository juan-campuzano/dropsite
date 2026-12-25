import { loadConfig, type Config } from "../src/config.js";

export const TEST_SECRET = "0123456789abcdef0123456789abcdef-test-secret";

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ DROPSITE_UPLOAD_SECRET: TEST_SECRET, ...env });
}

export interface ErrorJson {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
  };
}
