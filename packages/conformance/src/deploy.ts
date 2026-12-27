import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { TestUser } from "./admin.js";
import { api, upload, UPLOADED, type ApiResponse } from "./api.js";

export const sha = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");
export const entry = (path: string, content: string | Buffer) => ({
  path,
  hash: sha(content),
  size: Buffer.byteLength(content),
});
export type Files = Record<string, string | Buffer>;

export interface UploadJson {
  hash: string;
  size: number;
  method: string;
  url: string;
  headers: Record<string, string>;
}
export interface DeployJson {
  id: string;
  status: string;
  createdBy: string;
  createdAt: string;
  expiresAt?: string;
  finalizedAt?: string;
  fileCount: number;
  totalBytes: number;
  url?: string;
  uploads?: UploadJson[];
}

/**
 * Claim options for sites the milestone 1 suites serve: those suites check
 * what the edge serves without a session, so their sites are public. New
 * sites are private by default since milestone 2.
 */
export const PUBLIC = { visibility: "public" } as const;

export async function claim(
  user: TestUser,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<ApiResponse> {
  return api("POST", "/sites", { token: user.token, body: { name, ...extra } });
}

export function createDeploy(
  user: TestUser,
  site: string,
  files: unknown,
): Promise<ApiResponse<DeployJson>> {
  return api("POST", `/sites/${site}/deploys`, {
    token: user.token,
    body: { files },
  });
}

export function finalize(
  user: TestUser,
  site: string,
  id: string,
): Promise<ApiResponse<DeployJson>> {
  return api("POST", `/sites/${site}/deploys/${id}/finalize`, {
    token: user.token,
  });
}

/** Creates a deploy of `files` and uploads every blob the server asks for. */
export async function createAndUpload(
  user: TestUser,
  site: string,
  files: Files,
): Promise<DeployJson> {
  const res = await createDeploy(
    user,
    site,
    Object.entries(files).map(([p, c]) => entry(p, c)),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const byHash = new Map(Object.values(files).map((c) => [sha(c), c]));
  for (const u of res.body.uploads!)
    expect((await upload(u, byHash.get(u.hash)!)).status).toBe(UPLOADED);
  return res.body;
}

/** Claims `site` if needed and makes `files` its live version. */
export async function deploySite(
  user: TestUser,
  site: string,
  files: Files,
  claimOptions: Record<string, unknown> = PUBLIC,
): Promise<DeployJson> {
  const claimed = await claim(user, site, claimOptions);
  expect([200, 201]).toContain(claimed.status);
  const created = await createAndUpload(user, site, files);
  const fin = await finalize(user, site, created.id);
  expect(fin.status, JSON.stringify(fin.body)).toBe(200);
  return fin.body;
}
