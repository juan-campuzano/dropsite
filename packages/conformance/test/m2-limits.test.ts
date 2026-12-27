import { beforeAll, expect, test } from "vitest";
import { COOKIE } from "../src/config.js";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { apiOrigin, Browser, formFields } from "../src/browser.js";
import {
  decideDevice,
  pollDevice,
  signUp,
  startDevice,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

/**
 * Criteria that use up limits per client IP that cannot be configured: 10
 * device-flow starts per hour and 10 failed sign-ins per 15 minutes. The
 * limits live in the registry, so they outlast server restarts; this profile
 * runs last, and the tests that exhaust a limit run last in it.
 */
const signIn = (browser: Browser, email: string, password: string) =>
  browser.postForm("/login", { email, password, next: "/" }, { follow: false });

describeProfile("limits", "device flow and sign-in limits", () => {
  let ana: Person;

  beforeAll(async () => {
    ana = await signUp("Ana");
  });

  test("M2-DEVICE-001, M2-DEVICE-002 and M2-DEVICE-003 a code pair; its first poll is pending and a poll 1 second later is slow_down", async () => {
    const start = await startDevice();
    expect(start.deviceCode).toBeTruthy();
    expect(start.userCode).toMatch(
      /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/,
    );
    expect(start.verificationUri).toBe(`${apiOrigin}/device`);
    expect(start.expiresIn).toBe(600);
    expect(start.interval).toBe(5);

    const first = await pollDevice(start.deviceCode);
    expect(first.status).toBe(400);
    expect(first.body.error.code).toBe("authorization_pending");
    await new Promise((r) => setTimeout(r, 1000));
    const second = await pollDevice(start.deviceCode);
    expect(second.status).toBe(400);
    expect(second.body.error.code).toBe("slow_down");
  });

  test("M2-DEVICE-004 a code typed in lowercase without the hyphen is approved once", async () => {
    const start = await startDevice("conformance");
    await decideDevice(
      ana,
      start.userCode.replace("-", "").toLowerCase(),
      "approve",
    );
    const res = await pollDevice(start.deviceCode);
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^ds_cli_[A-Za-z0-9_-]{43}$/);
    expect(res.body.user.id).toBe(ana.id);
    expect((await api("GET", "/me", { token: res.body.token })).body.id).toBe(
      ana.id,
    );
    await new Promise((r) => setTimeout(r, 5000));
    const again = await pollDevice(start.deviceCode);
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("invalid_device_code");
  });

  test("M2-DEVICE-005 a denied code answers access_denied and makes no token", async () => {
    const before = (await api("GET", "/tokens", { token: ana.token })).body
      .tokens.length;
    const start = await startDevice("conformance");
    await decideDevice(ana, start.userCode, "deny");
    const res = await pollDevice(start.deviceCode);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("access_denied");
    expect(
      (await api("GET", "/tokens", { token: ana.token })).body.tokens,
    ).toHaveLength(before);
  });

  test("M2-DEVICE-007 and M2-DEVICE-009 without a session the approval page sends the browser to sign in and back, and shows the client name", async () => {
    const clientName = `conformance ${uniqueName("cli")}`;
    const start = await startDevice(clientName);
    const browser = new Browser();
    const first = await browser.go(start.verificationUriComplete);
    expect(new URL(first.last.url).pathname).toBe("/login");
    const next = formFields(first.last.text, 'action="/login"').next!;
    const signedIn = await browser.postForm("/login", {
      email: ana.email,
      password: ana.password,
      next,
    });
    expect(signedIn.last.url).toBe(
      `${apiOrigin}/device?code=${encodeURIComponent(start.userCode)}`,
    );
    expect(signedIn.last.text).toContain('value="approve"');
    expect(signedIn.last.text).toContain(start.userCode);
    expect(signedIn.last.text).toContain(clientName);
  });

  test("M2-ACCT-003 a wrong password and an unknown email look the same and set no session", async () => {
    const wrong = await signIn(new Browser(), ana.email, "not-the-password");
    const unknown = await signIn(
      new Browser(),
      `${uniqueName("nobody")}@example.com`,
      "not-the-password",
    );
    expect(wrong.first.status).toBe(401);
    expect(unknown.first.status).toBe(wrong.first.status);
    expect(wrong.first.text).toContain("Email or password is incorrect.");
    expect(unknown.first.text).toContain("Email or password is incorrect.");
    for (const res of [wrong, unknown])
      expect(
        res.first.setCookies.some((c) => c.startsWith(`${COOKIE.session}=`)),
      ).toBe(false);
  });

  test("M2-DEVICE-008 the 11th device start from one IP within an hour is rate limited", async () => {
    // Earlier tests already used some of this IP's starts this hour.
    const statuses: number[] = [];
    let limited: { error: { code: string } } | undefined;
    for (let i = 0; i < 11 && !limited; i++) {
      const res = await api("POST", "/auth/device", { body: {} });
      statuses.push(res.status);
      if (res.status === 429) limited = res.body;
    }
    expect(limited?.error.code, statuses.join(",")).toBe("rate_limited");
    expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
  });

  test("M2-ACCT-004 successful sign-ins from one address do not count toward the limit", async () => {
    for (let i = 0; i < 11; i++) {
      const res = await signIn(new Browser(), ana.email, ana.password);
      expect(res.first.status, `sign-in ${i + 1}`).toBe(302);
    }
  });

  test("M2-ACCT-004 after 10 failed sign-ins the next attempt is refused, even with the right password", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11 && !statuses.includes(429); i++)
      statuses.push(
        (await signIn(new Browser(), ana.email, "still-not-it")).first.status,
      );
    expect(statuses.at(-1), statuses.join(",")).toBe(429);
    expect(statuses.slice(0, -1).every((s) => s === 401)).toBe(true);
    const right = await signIn(new Browser(), ana.email, ana.password);
    expect(right.first.status).toBe(429);
    expect(
      right.first.setCookies.some((c) => c.startsWith(`${COOKIE.session}=`)),
    ).toBe(false);
  });
});
