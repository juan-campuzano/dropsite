import { describe, expect, test } from "vitest";
import { syncVisibilityMarkers } from "../src/markers.js";

describe("visibility markers on start (spec/milestone-2/docker.md#migration-from-milestone-1)", () => {
  test("every site's visibility is passed to the storage, public or not", async () => {
    const calls: Array<[string, string]> = [];
    const logged: unknown[] = [];
    await syncVisibilityMarkers(
      {
        listSiteVisibilities: async () => [
          { name: "m1-site", visibility: "public" },
          { name: "new-site", visibility: "private" },
        ],
      },
      {
        setVisibility: async (site, visibility) => {
          calls.push([site, visibility]);
        },
      },
      {
        info: (event: string, fields: unknown) =>
          logged.push({ event, fields }),
        error: () => {},
      } as never,
    );
    expect(calls).toEqual([
      ["m1-site", "public"],
      ["new-site", "private"],
    ]);
    expect(logged).toEqual([
      { event: "visibility_markers_synced", fields: { sites: 2 } },
    ]);
  });
});
