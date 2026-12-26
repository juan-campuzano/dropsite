import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { expect } from "vitest";
import { uniqueName, type TestUser } from "./admin.js";
import { api } from "./api.js";
import { apiOrigin, Browser, formFields } from "./browser.js";
import { config, siteUrl } from "./config.js";
import { createAndUpload, finalize, sha } from "./deploy.js";

/**
 * People for the milestone 2 criteria. Each one signs up through `/signup`,
 * which signs them in on the API host, so the suite needs no password
 * sign-ins (those are limited to 10 per 15 minutes per client IP, and the
 * whole suite runs from one IP). Ana and Ben are then made verified
 * publishers with the operator's admin commands, as the criteria assume.
 */
export interface Person extends TestUser {
  password: string;
  browser: Browser;
}

const admin = (args: string) =>
  execSync(`${config.admin} ${args}`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const adminCommand = admin;

export async function signUp(
  name: string,
  options: { verified?: boolean; publisher?: boolean } = {},
): Promise<Person> {
  const email = `${uniqueName(name.toLowerCase())}@example.com`;
  const password = `pw-${randomBytes(9).toString("base64url")}`;
  const browser = new Browser();
  const { first } = await browser.postForm(
    "/signup",
    { name, email, password, next: "/" },
    { follow: false },
  );
  expect(first.status, first.text).toBe(302);
  if (options.verified ?? true) admin(`users verify-email --email ${email}`);
  if (options.publisher ?? true) admin(`users allow-publish --email ${email}`);
  const token = admin(`tokens create --email ${email} --label conformance`);
  const me = await api("GET", "/me", { token });
  expect(me.status).toBe(200);
  return { id: me.body.id, name, email, password, token, browser };
}

/** Ana, Ben and Dee (verified publishers) and Cid (unverified, not a publisher). */
export async function cast() {
  const [ana, ben, dee, cid] = await Promise.all([
    signUp("Ana"),
    signUp("Ben"),
    signUp("Dee"),
    signUp("Cid", { verified: false, publisher: false }),
  ]);
  return { ana, ben, dee, cid };
}

export const siteOrigin = (site: string) => siteUrl(site).replace(/\/$/, "");

/** A site of `owner` with a live deploy holding `index.html` and `a.css`. */
export async function liveSite(
  owner: TestUser,
  visibility: "private" | "signed-in" | "public" = "private",
  prefix = "m2",
): Promise<string> {
  const site = uniqueName(prefix);
  const claimed = await api("POST", "/sites", {
    token: owner.token,
    body: { name: site, visibility },
  });
  expect(claimed.status).toBe(201);
  const files = {
    "index.html": `<h1>${site}</h1>`,
    "a.css": "body{color:red}",
  };
  const created = await createAndUpload(owner, site, files);
  expect((await finalize(owner, site, created.id)).status).toBe(200);
  return site;
}

export const invite = async (owner: TestUser, site: string, email: string) => {
  const res = await api("POST", `/sites/${site}/invites`, {
    token: owner.token,
    body: { email },
  });
  expect([200, 201]).toContain(res.status);
};

/**
 * The full site sign-in flow for `person` (spec/milestone-2/site-sign-in.md),
 * answering Allow on the consent page when it appears. Returns the hops and
 * whether consent was asked.
 */
export async function signInToSite(
  person: Person,
  site: string,
  returnPath = "/",
) {
  const start = `${siteOrigin(site)}/_ds/login?return=${encodeURIComponent(returnPath)}`;
  let { hops, last } = await person.browser.go(start);
  let consented = false;
  if (
    last.status === 200 &&
    last.url.startsWith(`${apiOrigin}/authorize`) &&
    last.text.includes('value="allow"')
  ) {
    consented = true;
    const fields = formFields(last.text, 'value="allow"');
    const posted = await person.browser.postForm("/authorize", fields);
    hops = [...hops, ...posted.hops];
    last = posted.last;
  }
  return { hops, last, consented };
}

/** Signs in to the site and returns the site token from `/_ds/session`. */
export async function siteToken(person: Person, site: string): Promise<string> {
  const { last } = await signInToSite(person, site);
  expect(last.status, last.text.slice(0, 200)).toBe(200);
  const session = await person.browser.request(
    `${siteOrigin(site)}/_ds/session`,
  );
  const token = session.json().token as string | null;
  expect(token).toMatch(/^ds_site_/);
  return token!;
}

/** A user file of `content`, created, uploaded and completed with `token`. */
export async function readyFile(
  token: string,
  site: string,
  name: string,
  content: string | Buffer,
  contentType = "application/octet-stream",
) {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  const created = await api("POST", `/sites/${site}/files`, {
    token,
    body: { name, size: bytes.length, contentType, sha256: sha(bytes) },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const put = await fetch(created.body.upload.url, {
    method: created.body.upload.method,
    headers: created.body.upload.headers,
    body: new Uint8Array(bytes),
  });
  expect(put.status).toBe(204);
  const done = await api(
    "POST",
    `/sites/${site}/files/${created.body.file.id}/complete`,
    { token },
  );
  expect(done.status).toBe(200);
  return done.body as {
    id: string;
    name: string;
    url: string;
    sha256: string;
    status: string;
  };
}

/** Starts the device flow; the answer of `POST /auth/device`. */
export async function startDevice(clientName?: string) {
  const res = await api("POST", "/auth/device", {
    body: clientName === undefined ? {} : { clientName },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresIn: number;
    interval: number;
  };
}

/** Opens the approval page for `code` as `person` and answers it. */
export async function decideDevice(
  person: Person,
  code: string,
  decision: "approve" | "deny",
) {
  const page = await person.browser.go(
    `${apiOrigin}/device?code=${encodeURIComponent(code)}`,
  );
  expect(page.last.status, page.last.text.slice(0, 300)).toBe(200);
  const fields = formFields(page.last.text, `value="${decision}"`);
  const posted = await person.browser.postForm("/device", fields, {
    follow: false,
  });
  expect(posted.first.status).toBe(200);
  return page.last;
}

export const pollDevice = (deviceCode: string) =>
  api("POST", "/auth/device/token", { body: { deviceCode } });

/** A CLI token for `person` through the device flow. */
export async function deviceToken(person: Person): Promise<string> {
  const start = await startDevice("conformance");
  await decideDevice(person, start.userCode, "approve");
  const polled = await pollDevice(start.deviceCode);
  expect(polled.status, JSON.stringify(polled.body)).toBe(200);
  return polled.body.token as string;
}
