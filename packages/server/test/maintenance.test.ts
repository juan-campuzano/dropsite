import { describe, expect, test } from "vitest";
import { runMaintenance } from "../src/maintenance.js";
import { testApi } from "./helpers.js";

describe("scheduled maintenance (spec/milestone-3/api.md#runtime)", () => {
  test("device codes are deleted a day after they expire", async () => {
    const t = await testApi();
    await t.registry.createDeviceCode({
      deviceCodeHash: "a".repeat(64),
      userCode: "BCDFGHJK",
      clientName: null,
      createdAt: t.clock().toISOString(),
      expiresAt: new Date(t.clock().getTime() + 600_000).toISOString(),
      intervalSeconds: 5,
    });
    const run = () => runMaintenance(t);
    t.clock.advance(3600);
    expect(await run()).toEqual({ pendingFiles: 0, deviceCodes: 0 });
    t.clock.advance(24 * 3600);
    expect(await run()).toEqual({ pendingFiles: 0, deviceCodes: 1 });
  });
});
