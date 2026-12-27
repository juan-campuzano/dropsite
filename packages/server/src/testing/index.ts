/**
 * Test helpers for adapters and the server. Not part of the runtime API:
 * import from `@dropsite/server/testing` in tests only.
 */
export { describeRegistryContract } from "./registry-contract.js";
export { createMemoryRegistry } from "./memory-registry.js";
export { createMemoryAuth } from "./memory-auth.js";
export type { MemoryAuth } from "./memory-auth.js";
export { createRecordingStorage } from "./recording-storage.js";
export { createMemoryStorage } from "./memory-storage.js";
export type { MemoryStorage } from "./memory-storage.js";
export { createMemoryDatabase } from "./memory-database.js";
export { describeDatabaseContract } from "./database-contract.js";
export { zip } from "./zip.js";
export type { ZipEntry } from "./zip.js";
