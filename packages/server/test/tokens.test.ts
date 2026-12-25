import { beforeEach, describe, expect, test } from "vitest";
import { hashToken } from "../src/tokens.js";
import { normalizeUserCode } from "../src/routes/tokens.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const ORIGIN = "http://api.localhost:8080";

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

describe("account tokens (spec/milestone-2/tokens-and-cli-login.md)", () => {
  let t: TestApi;

  beforeEach(async () => {
    t = await testApi();
  });

  test("M2-TOKEN-001 POST /tokens creates a personal token that works and is listed without its value", async () => {
    const res = await t.call("POST", "/v1/tokens", t.ana.token, {
      label: "ci",
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      token: string;
      id: string;
      kind: string;
      label: string;
    };
    expect(created.token).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}$/);
    expect(created).toMatchObject({ kind: "pat", label: "ci" });

    const me = await t.call("GET", "/v1/me", created.token);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { id: string }).id).toBe(t.ana.id);

    const list = await t.call("GET", "/v1/tokens", t.ana.token);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(created.token);
    const { tokens } = JSON.parse(text) as {
      tokens: Array<Record<string, unknown>>;
    };
    expect(tokens).toContainEqual(
      expect.objectContaining({
        id: created.id,
        kind: "pat",
        label: "ci",
        expiresAt: null,
      }),
    );
    for (const token of tokens) {
      expect(Object.keys(token).sort()).toEqual(
        ["createdAt", "expiresAt", "id", "kind", "label", "lastUsedAt"].sort(),
      );
    }
  });

  test("POST /tokens requires a label of 1 to 100 characters", async () => {
    for (const body of [{}, { label: "" }, { label: "x".repeat(101) }, []]) {
      const res = await t.call("POST", "/v1/tokens", t.ana.token, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorJson).error.code).toBe(
        "invalid_request",
      );
    }
  });

  test("M2-TOKEN-002 DELETE /tokens/{id} revokes the token", async () => {
    const created = (await (
      await t.call("POST", "/v1/tokens", t.ana.token, { label: "x" })
    ).json()) as { token: string; id: string };
    const res = await t.call("DELETE", `/v1/tokens/${created.id}`, t.ana.token);
    expect(res.status).toBe(204);
    const after = await t.call("GET", "/v1/me", created.token);
    expect(after.status).toBe(401);
    expect(((await after.json()) as ErrorJson).error.code).toBe(
      "unauthenticated",
    );
  });

  test("M2-TOKEN-003 DELETE /tokens/current revokes only the calling token", async () => {
    const other = (await (
      await t.call("POST", "/v1/tokens", t.ana.token, { label: "other" })
    ).json()) as { token: string };
    const res = await t.call("DELETE", "/v1/tokens/current", t.ana.token);
    expect(res.status).toBe(204);
    expect((await t.call("GET", "/v1/me", t.ana.token)).status).toBe(401);
    expect((await t.call("GET", "/v1/me", other.token)).status).toBe(200);
  });

  test("M2-TOKEN-004 another user's token id answers 404 token_not_found", async () => {
    const res = await t.call("DELETE", "/v1/tokens/tok_ana", t.ben.token);
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "token_not_found",
    );
    expect((await t.call("GET", "/v1/me", t.ana.token)).status).toBe(200);

    const unknown = await t.call("DELETE", "/v1/tokens/tok_nope", t.ben.token);
    expect(unknown.status).toBe(404);
  });

  test("M2-TOKEN-005 the 51st account token answers 403 token_limit_reached", async () => {
    // Ana already holds one token (tok_ana).
    for (let i = 1; i < 50; i++) {
      await t.registry.createAccountToken({
        id: `tok_extra_${i}`,
        userId: t.ana.id,
        tokenHash: hashToken(`extra-${i}`),
        label: null,
        kind: "pat",
        createdAt: t.clock().toISOString(),
        expiresAt: null,
      });
    }
    const res = await t.call("POST", "/v1/tokens", t.ana.token, {
      label: "one too many",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "token_limit_reached",
    );
  });
});

describe("device-code flow", () => {
  let t: TestApi;
  let cookie: string;

  beforeEach(async () => {
    t = await testApi();
    const res = await t.app.request("/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        email: "ana@example.com",
        password: "ana-password-123",
        next: "/",
      }).toString(),
    });
    cookie = res.headers
      .getSetCookie()
      .find((c) => c.startsWith("ds_session="))!
      .split(";")[0]!;
  });

  async function start(
    body: unknown = {},
    ip = "203.0.113.7",
  ): Promise<Response> {
    return t.app.request("/v1/auth/device", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify(body),
    });
  }

  async function started(body: unknown = {}): Promise<DeviceStart> {
    const res = await start(body);
    expect(res.status).toBe(200);
    return (await res.json()) as DeviceStart;
  }

  const poll = (deviceCode: string) =>
    t.call("POST", "/v1/auth/device/token", undefined, { deviceCode });

  async function errorCode(res: Response): Promise<string> {
    return ((await res.json()) as ErrorJson).error.code;
  }

  const devicePage = (code: string) =>
    t.app.request(`/device?code=${encodeURIComponent(code)}`, {
      headers: { Cookie: cookie },
    });

  const decide = (code: string, decision: "approve" | "deny") =>
    t.app.request("/device", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code, decision }).toString(),
    });

  test("M2-DEVICE-001 POST /auth/device returns a code pair", async () => {
    const body = await started();
    expect(body.deviceCode.length).toBeGreaterThanOrEqual(43);
    expect(body.userCode).toMatch(
      /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/,
    );
    expect(body.verificationUri).toBe(`${ORIGIN}/device`);
    expect(body.verificationUriComplete).toBe(
      `${ORIGIN}/device?code=${body.userCode}`,
    );
    expect(body.expiresIn).toBe(600);
    expect(body.interval).toBe(5);
  });

  test("POST /auth/device accepts an empty body and checks clientName", async () => {
    const empty = await t.app.request("/v1/auth/device", { method: "POST" });
    expect(empty.status).toBe(200);
    const bad = await start({ clientName: "" });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("invalid_request");
  });

  test("M2-DEVICE-002 the first poll answers authorization_pending", async () => {
    const { deviceCode } = await started();
    const res = await poll(deviceCode);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("authorization_pending");
  });

  test("M2-DEVICE-003 polling again 1 second later answers slow_down", async () => {
    const { deviceCode } = await started();
    await poll(deviceCode);
    t.clock.advance(1);
    const res = await poll(deviceCode);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("slow_down");
  });

  test("M2-DEVICE-004 an approved code gives a working CLI token once", async () => {
    const { deviceCode, userCode } = await started({
      clientName: "dropsite CLI on ana-laptop",
    });
    const typed = userCode.replace("-", "").toLowerCase();
    expect((await devicePage(typed)).status).toBe(200);
    const approved = await decide(typed, "approve");
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain("go back to your terminal");

    const res = await poll(deviceCode);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      token: string;
      tokenId: string;
      user: { id: string; email: string };
    };
    expect(body.token).toMatch(/^ds_cli_[A-Za-z0-9_-]{43}$/);
    expect(body.user).toMatchObject({ id: t.ana.id, email: "ana@example.com" });

    const me = await t.call("GET", "/v1/me", body.token);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { id: string }).id).toBe(t.ana.id);

    const tokens = (await (
      await t.call("GET", "/v1/tokens", body.token)
    ).json()) as {
      tokens: Array<{
        id: string;
        kind: string;
        label: string;
        expiresAt: string;
      }>;
    };
    expect(tokens.tokens).toContainEqual(
      expect.objectContaining({
        id: body.tokenId,
        kind: "cli",
        label: "dropsite CLI on ana-laptop",
      }),
    );

    t.clock.advance(6);
    const again = await poll(deviceCode);
    expect(again.status).toBe(400);
    expect(await errorCode(again)).toBe("invalid_device_code");
  });

  test("M2-DEVICE-005 a denied code answers access_denied and creates no token", async () => {
    const { deviceCode, userCode } = await started();
    const denied = await decide(userCode, "deny");
    expect(denied.status).toBe(200);
    const res = await poll(deviceCode);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("access_denied");
    const tokens = (await (
      await t.call("GET", "/v1/tokens", t.ana.token)
    ).json()) as { tokens: unknown[] };
    expect(tokens.tokens).toHaveLength(1);
  });

  test("M2-DEVICE-006 a code older than 10 minutes is expired and refused on /device", async () => {
    const { deviceCode, userCode } = await started();
    t.clock.advance(601);
    const res = await poll(deviceCode);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("expired_token");
    const pageRes = await devicePage(userCode);
    expect(pageRes.status).toBe(400);
    expect(await pageRes.text()).toContain("unknown, already used or expired");
    const decided = await decide(userCode, "approve");
    expect(decided.status).toBe(400);
  });

  test("M2-DEVICE-007 without a session the approval page goes through /login and back", async () => {
    const { verificationUriComplete, userCode } = await started();
    const path =
      new URL(verificationUriComplete).pathname +
      new URL(verificationUriComplete).search;
    const res = await t.app.request(path);
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/login?next=")).toBe(true);
    const next = new URL(location, ORIGIN).searchParams.get("next")!;
    expect(next).toBe(`/device?code=${userCode}`);

    const signedIn = await t.app.request("/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        email: "ana@example.com",
        password: "ana-password-123",
        next,
      }).toString(),
    });
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe(`/device?code=${userCode}`);
    const page = await t.app.request(signedIn.headers.get("location")!, {
      headers: { Cookie: cookie },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`value="${userCode}"`);
  });

  test("M2-DEVICE-008 the 11th start from one IP within an hour answers 429", async () => {
    for (let i = 0; i < 10; i++) expect((await start()).status).toBe(200);
    const res = await start();
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("rate_limited");
    expect((await start({}, "198.51.100.1")).status).toBe(200);
  });

  test("M2-DEVICE-009 the approval page shows the clientName", async () => {
    const { userCode } = await started({ clientName: "dropsite CLI on <ana>" });
    const res = await devicePage(userCode);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("dropsite CLI on &lt;ana&gt;");
    expect(text).toContain("ana@example.com");
  });

  test("the approval page asks for a code, refuses wrong ones and waits after 5", async () => {
    const empty = await t.app.request("/device", {
      headers: { Cookie: cookie },
    });
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("Enter the code");
    for (let i = 0; i < 5; i++)
      expect((await devicePage("BCDF-BCDF")).status).toBe(400);
    expect((await devicePage("BCDF-BCDF")).status).toBe(429);
  });

  test("approving requires a form from the API origin", async () => {
    const { userCode } = await started();
    const res = await t.app.request("/device", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "https://evil.example",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        code: userCode,
        decision: "approve",
      }).toString(),
    });
    expect(res.status).toBe(403);
  });

  test("user codes match ignoring case, spaces and hyphens", () => {
    expect(normalizeUserCode(" bcdf-ghjk ")).toBe("BCDFGHJK");
    expect(normalizeUserCode("BCDF GHJK")).toBe("BCDFGHJK");
    expect(normalizeUserCode("BCDA-GHJK")).toBeNull();
    expect(normalizeUserCode("BCDFGHJ")).toBeNull();
  });
});
