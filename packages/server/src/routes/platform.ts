import type { Context } from "hono";
import type { ApiApp, AppEnv } from "../app.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import { html, page, PAGE_HEADERS, type Raw } from "../pages.js";
import type { Auth, DeviceCodeRecord, Registry, User } from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import { randomToken } from "../site-auth.js";
import { hashToken } from "../tokens.js";
import { formatUserCode, normalizeUserCode } from "./tokens.js";

export interface PlatformDependencies {
  config: Config;
  auth: Auth;
  registry: Registry;
  clock: () => Date;
  rateLimits: RateLimiter;
}

/** The only place a native app's sign-in may return to. */
const APP_REDIRECT_URI = "dropsite://auth";

interface AppRequest {
  clientName: string;
  state: string;
  codeChallenge: string;
}

const PROVIDER_LABELS = { github: "GitHub", google: "Google" } as const;

/**
 * A path on the API host to go to after signing in, or `/` when `raw` is not
 * one: it must start with `/`, not `//`, and have no backslash or control
 * character, so it can never send the browser to another site.
 */
export function safeNext(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return "/";
  return raw;
}

/** The client's address, as added by the trusted proxy in front of the server. */
export function clientIp(c: Context<AppEnv>): string {
  const forwarded = c.req.header("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "direct";
}

export function htmlResponse(
  status: number,
  body: string,
  setCookies: string[] = [],
  extra: Record<string, string> = {},
): Response {
  const headers = new Headers({ ...PAGE_HEADERS, ...extra });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(body, { status, headers });
}

export function redirect(
  location: string,
  setCookies: string[] = [],
): Response {
  const headers = new Headers({ Location: location });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/** Pages on the API host and the adapter's `/auth/` routes (spec/milestone-2/accounts.md). */
export function platformRoutes(app: ApiApp, deps: PlatformDependencies): void {
  const { config, auth, registry, clock, rateLimits } = deps;

  /** Calls one of the adapter's JSON routes on behalf of a page. */
  async function callAuth(
    path: string,
    body: Record<string, unknown>,
    original: Request,
  ): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json",
      origin: config.apiOrigin,
    });
    for (const name of ["cookie", "x-forwarded-for", "user-agent"]) {
      const value = original.headers.get(name);
      if (value) headers.set(name, value);
    }
    const response = await auth.handle(
      new Request(`${config.apiOrigin}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    return response ?? new Response(null, { status: 404 });
  }

  /** `403` unless a form was posted from the API origin itself. */
  function checkOrigin(c: Context<AppEnv>): Response | null {
    if (c.req.header("origin") === config.apiOrigin) return null;
    return htmlResponse(
      403,
      page(
        "Not allowed",
        html`<h1>Not allowed</h1>
          <p>This form can only be sent from ${config.apiOrigin}.</p>`,
      ),
    );
  }

  async function form(c: Context<AppEnv>): Promise<Record<string, string>> {
    const body = await c.req.parseBody().catch(() => ({}));
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(body))
      if (typeof value === "string") out[key] = value;
    return out;
  }

  function loginPage(next: string, error?: string, email = ""): string {
    const methods = auth.methods();
    const query = next === "/" ? "" : `?next=${encodeURIComponent(next)}`;
    const providers: Raw[] = methods.providers.map(
      (provider) =>
        html`<form method="post" action="/login/${provider}">
          <input type="hidden" name="next" value="${next}" />
          <button class="secondary" type="submit">
            Continue with ${PROVIDER_LABELS[provider]}
          </button>
        </form>`,
    );
    return page(
      "Sign in",
      html`<h1>Sign in to dropsite</h1>
        ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
        <form method="post" action="/login">
          <input type="hidden" name="next" value="${next}" />
          <label
            >Email<input
              type="email"
              name="email"
              autocomplete="email"
              required
              value="${email}"
          /></label>
          <label
            >Password<input
              type="password"
              name="password"
              autocomplete="current-password"
              required
          /></label>
          <button type="submit">Sign in</button>
        </form>
        ${providers}
        ${methods.signUp ? html`<p class="note">New here? <a href="/signup${query}">Create an account</a>.</p>` : ""}
        <p class="note">
          <a href="/reset-password">Forgot your password?</a>
        </p>`,
    );
  }

  app.get("/", async (c) => {
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) return redirect("/login");
    return htmlResponse(
      200,
      page(
        "Account",
        html`<h1>You're signed in</h1>
          <p>${user.name} (${user.email})</p>
          <form method="post" action="/logout">
            <button class="secondary" type="submit">Sign out</button>
          </form>`,
      ),
    );
  });

  app.get("/login", async (c) => {
    const next = safeNext(c.req.query("next"));
    if (await auth.getSessionUser(c.req.raw)) return redirect(next);
    return htmlResponse(200, loginPage(next));
  });

  app.post("/login", async (c) => {
    const denied = checkOrigin(c);
    if (denied) return denied;
    const fields = await form(c);
    const next = safeNext(fields.next);
    const email = fields.email ?? "";
    try {
      await rateLimits.checkSignIn(email, clientIp(c));
    } catch (error) {
      if (error instanceof ApiError && error.code === "rate_limited") {
        return htmlResponse(
          429,
          loginPage(
            next,
            "Too many sign-in attempts. Wait a few minutes and try again.",
            email,
          ),
          [],
          error.headers,
        );
      }
      throw error;
    }
    const res = await callAuth(
      "/auth/sign-in/email",
      { email, password: fields.password ?? "", rememberMe: true },
      c.req.raw,
    );
    if (res.ok) return redirect(next, res.headers.getSetCookie());
    // Only failed sign-ins count toward the limit; a server error is not one.
    if (res.status < 500) await rateLimits.signInFailed(email, clientIp(c));
    if (res.status === 429) {
      return htmlResponse(
        429,
        loginPage(
          next,
          "Too many sign-in attempts. Wait a few minutes and try again.",
          email,
        ),
      );
    }
    return htmlResponse(
      401,
      loginPage(next, "Email or password is incorrect.", email),
    );
  });

  app.post("/login/:provider", async (c) => {
    const denied = checkOrigin(c);
    if (denied) return denied;
    const provider = c.req.param("provider");
    if (!(auth.methods().providers as string[]).includes(provider))
      return htmlResponse(404, page("Not found", html`<h1>Not found</h1>`));
    const fields = await form(c);
    const next = safeNext(fields.next);
    const res = await callAuth(
      "/auth/sign-in/social",
      {
        provider,
        callbackURL: `${config.apiOrigin}${next}`,
        errorCallbackURL: `${config.apiOrigin}/login`,
        newUserCallbackURL: `${config.apiOrigin}${next}`,
      },
      c.req.raw,
    );
    const body = (await res.json().catch(() => ({}))) as { url?: unknown };
    if (!res.ok || typeof body.url !== "string")
      return htmlResponse(
        502,
        loginPage(
          next,
          "Sign-in with that provider is not available right now.",
        ),
      );
    return redirect(body.url, res.headers.getSetCookie());
  });

  function signupPage(
    next: string,
    error?: string,
    values: Record<string, string> = {},
  ): string {
    return page(
      "Create an account",
      html`<h1>Create a dropsite account</h1>
        ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
        <form method="post" action="/signup">
          <input type="hidden" name="next" value="${next}" />
          <label
            >Name<input
              name="name"
              autocomplete="name"
              required
              maxlength="100"
              value="${values.name ?? ""}"
          /></label>
          <label
            >Email<input
              type="email"
              name="email"
              autocomplete="email"
              required
              value="${values.email ?? ""}"
          /></label>
          <label
            >Password (10 to 128 characters)<input
              type="password"
              name="password"
              autocomplete="new-password"
              minlength="10"
              maxlength="128"
              required
          /></label>
          <button type="submit">Create account</button>
        </form>
        <p class="note">Already have one? <a href="/login">Sign in</a>.</p>`,
    );
  }

  const notFoundPage = () =>
    htmlResponse(404, page("Not found", html`<h1>Not found</h1>`));

  app.get("/signup", (c) => {
    if (config.signup !== "open") return notFoundPage();
    return htmlResponse(200, signupPage(safeNext(c.req.query("next"))));
  });

  app.post("/signup", async (c) => {
    if (config.signup !== "open") return notFoundPage();
    const denied = checkOrigin(c);
    if (denied) return denied;
    const fields = await form(c);
    const next = safeNext(fields.next);
    const name = (fields.name ?? "").trim();
    const password = fields.password ?? "";
    if (name.length < 1 || name.length > 100)
      return htmlResponse(
        400,
        signupPage(next, "Enter a name of 1 to 100 characters.", fields),
      );
    if (password.length < 10 || password.length > 128)
      return htmlResponse(
        400,
        signupPage(next, "Use a password of 10 to 128 characters.", fields),
      );
    const res = await callAuth(
      "/auth/sign-up/email",
      {
        name,
        email: fields.email ?? "",
        password,
        callbackURL: `${config.apiOrigin}/verify-email`,
      },
      c.req.raw,
    );
    if (res.ok) return redirect(next, res.headers.getSetCookie());
    if (res.status === 422)
      return htmlResponse(
        409,
        signupPage(
          next,
          "An account with this email already exists. Sign in instead.",
          fields,
        ),
      );
    return htmlResponse(
      400,
      signupPage(next, "Check the email and password and try again.", fields),
    );
  });

  app.post("/logout", async (c) => {
    const denied = checkOrigin(c);
    if (denied) return denied;
    const headers = await auth.signOut(c.req.raw);
    const fields = await form(c);
    const next = safeNext(fields.next);
    const target =
      next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
    return redirect(target, headers.getSetCookie());
  });

  app.get("/verify-email", (c) => {
    const failed = c.req.query("error") !== undefined;
    return htmlResponse(
      failed ? 400 : 200,
      page(
        "Email verification",
        failed
          ? html`<h1>This link doesn't work</h1>
              <p>
                It has expired or is not valid. Sign in and ask for a new one.
              </p>`
          : html`<h1>Your email address is verified</h1>
              <p>
                You can close this page, or <a href="/">go to your account</a>.
              </p>`,
      ),
    );
  });

  function resetRequestPage(message?: Raw): string {
    if (!auth.methods().emailDelivery) {
      return page(
        "Reset your password",
        html`<h1>Reset your password</h1>
          <p>
            This instance can't send email. Ask its operator to reset your
            password.
          </p>`,
      );
    }
    return page(
      "Reset your password",
      html`<h1>Reset your password</h1>
        ${message ?? ""}
        <form method="post" action="/reset-password">
          <label
            >Email<input
              type="email"
              name="email"
              autocomplete="email"
              required
          /></label>
          <button type="submit">Send a reset link</button>
        </form>`,
    );
  }

  function resetFormPage(token: string, error?: string): string {
    return page(
      "Choose a new password",
      html`<h1>Choose a new password</h1>
        ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
        <form method="post" action="/reset-password">
          <input type="hidden" name="token" value="${token}" />
          <label
            >New password (10 to 128 characters)<input
              type="password"
              name="password"
              autocomplete="new-password"
              minlength="10"
              maxlength="128"
              required
          /></label>
          <button type="submit">Change password</button>
        </form>`,
    );
  }

  app.get("/reset-password", (c) => {
    const token = c.req.query("token");
    if (token && auth.methods().emailDelivery)
      return htmlResponse(200, resetFormPage(token));
    return htmlResponse(200, resetRequestPage());
  });

  app.post("/reset-password", async (c) => {
    if (!auth.methods().emailDelivery)
      return htmlResponse(200, resetRequestPage());
    const denied = checkOrigin(c);
    if (denied) return denied;
    const fields = await form(c);
    if (fields.token) {
      const password = fields.password ?? "";
      if (password.length < 10 || password.length > 128)
        return htmlResponse(
          400,
          resetFormPage(
            fields.token,
            "Use a password of 10 to 128 characters.",
          ),
        );
      const res = await callAuth(
        "/auth/reset-password",
        { newPassword: password, token: fields.token },
        c.req.raw,
      );
      if (!res.ok)
        return htmlResponse(
          400,
          resetFormPage(
            fields.token,
            "This reset link has expired or was already used.",
          ),
        );
      return htmlResponse(
        200,
        page(
          "Password changed",
          html`<h1>Password changed</h1>
            <p><a href="/login">Sign in</a> with your new password.</p>`,
        ),
      );
    }
    await callAuth(
      "/auth/request-password-reset",
      {
        email: fields.email ?? "",
        redirectTo: `${config.apiOrigin}/reset-password`,
      },
      c.req.raw,
    );
    // The same answer whether or not the email belongs to a user.
    return htmlResponse(
      200,
      resetRequestPage(
        html`<p class="note">
          If an account uses that email, a reset link is on its way. It works
          once, for 1 hour.
        </p>`,
      ),
    );
  });

  // Device-code approval (spec/milestone-2/tokens-and-cli-login.md).

  function deviceCodeForm(code: string, error?: string): string {
    return page(
      "Connect a device",
      html`<h1>Connect a device</h1>
        ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
        <p>Enter the code shown in your terminal.</p>
        <form method="get" action="/device">
          <label
            >Code<input
              name="code"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              required
              value="${code}"
          /></label>
          <button type="submit">Continue</button>
        </form>`,
    );
  }

  function deviceApprovalPage(user: User, record: DeviceCodeRecord): string {
    const shown = formatUserCode(record.userCode);
    const decision = (approve: boolean) =>
      html`<form method="post" action="/device">
        <input type="hidden" name="code" value="${shown}" />
        <input
          type="hidden"
          name="decision"
          value="${approve ? "approve" : "deny"}"
        />
        <button class="${approve ? "" : "secondary"}" type="submit">
          ${approve ? "Approve" : "Deny"}
        </button>
      </form>`;
    return page(
      "Connect a device",
      html`<h1>Connect a device?</h1>
        <p>
          <strong>${record.clientName ?? "dropsite CLI"}</strong> asked to sign
          in as ${user.email} at
          <time datetime="${record.createdAt}">${record.createdAt}</time>.
        </p>
        <p>Code: <strong>${shown}</strong></p>
        <p class="note">
          Approve only if you started this from your own terminal and the code
          matches.
        </p>
        ${decision(true)} ${decision(false)}`,
    );
  }

  /**
   * Looks up a typed code for the signed-in user, counting wrong codes.
   * Returns the record, or the page to show instead.
   */
  async function findDeviceCode(
    user: User,
    typed: string,
  ): Promise<DeviceCodeRecord | Response> {
    const userCode = normalizeUserCode(typed);
    const record = userCode
      ? await registry.findDeviceCodeByUserCode(userCode, { now: clock() })
      : null;
    if (record) return record;
    try {
      await rateLimits.deviceWrongCode(user.id);
    } catch (error) {
      if (error instanceof ApiError && error.code === "rate_limited") {
        return htmlResponse(
          429,
          deviceCodeForm(
            typed,
            "Too many wrong codes. Wait a minute and try again.",
          ),
          [],
          error.headers,
        );
      }
      throw error;
    }
    return htmlResponse(
      400,
      deviceCodeForm(
        typed,
        "That code is unknown, already used or expired. Check the code in your terminal.",
      ),
    );
  }

  app.get("/device", async (c) => {
    const typed = c.req.query("code") ?? "";
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) {
      const back = typed
        ? `/device?code=${encodeURIComponent(typed)}`
        : "/device";
      return redirect(`/login?next=${encodeURIComponent(back)}`);
    }
    if (!typed.trim()) return htmlResponse(200, deviceCodeForm(""));
    const found = await findDeviceCode(user, typed);
    if (found instanceof Response) return found;
    return htmlResponse(200, deviceApprovalPage(user, found));
  });

  app.post("/device", async (c) => {
    const denied = checkOrigin(c);
    if (denied) return denied;
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) return redirect("/login?next=%2Fdevice");
    const fields = await form(c);
    const typed = fields.code ?? "";
    const found = await findDeviceCode(user, typed);
    if (found instanceof Response) return found;
    const approve = fields.decision === "approve";
    const decided = await registry.decideDeviceCode(
      found.userCode,
      approve ? { approve: true, userId: user.id } : { approve: false },
      { now: clock() },
    );
    if (!decided) {
      return htmlResponse(
        400,
        deviceCodeForm(typed, "That code is no longer waiting for approval."),
      );
    }
    return htmlResponse(
      200,
      page(
        approve ? "Device connected" : "Request denied",
        approve
          ? html`<h1>Device connected</h1>
              <p>You can go back to your terminal.</p>`
          : html`<h1>Request denied</h1>
              <p>The device was not signed in. You can close this page.</p>`,
      ),
    );
  });

  // Sign-in of a native app (spec/milestone-4/app.md): authorization code
  // with PKCE through the phone's browser, always asked, never skipped, since
  // any app can claim the `dropsite` scheme.

  function appRequest(fields: Record<string, string>): AppRequest | Response {
    const clientName = (fields.client_name ?? "").trim() || "dropsite app";
    if (
      fields.redirect_uri !== APP_REDIRECT_URI ||
      fields.code_challenge_method !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(fields.code_challenge ?? "") ||
      !fields.state ||
      fields.state.length > 512 ||
      clientName.length > 64 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/.test(clientName)
    ) {
      return htmlResponse(
        400,
        page(
          "Sign-in not possible",
          html`<h1>Sign-in not possible</h1>
            <p>
              The app's request is not one this server accepts. Update the app
              and try again.
            </p>`,
        ),
      );
    }
    return {
      clientName,
      state: fields.state,
      codeChallenge: fields.code_challenge!,
    };
  }

  function appApprovalPage(user: User, request: AppRequest): string {
    const decision = (approve: boolean) =>
      html`<form method="post" action="/authorize/app">
        <input type="hidden" name="redirect_uri" value="${APP_REDIRECT_URI}" />
        <input type="hidden" name="state" value="${request.state}" />
        <input
          type="hidden"
          name="code_challenge"
          value="${request.codeChallenge}"
        />
        <input type="hidden" name="code_challenge_method" value="S256" />
        <input type="hidden" name="client_name" value="${request.clientName}" />
        <input
          type="hidden"
          name="decision"
          value="${approve ? "approve" : "deny"}"
        />
        <button class="${approve ? "" : "secondary"}" type="submit">
          ${approve ? "Approve" : "Deny"}
        </button>
      </form>`;
    return page(
      "Sign in an app",
      html`<h1>Sign in an app?</h1>
        <p>
          <strong>${request.clientName}</strong> asks to manage your sites as
          ${user.email}: deploy, share and delete them.
        </p>
        <p class="note">
          Approve only if you just started this from the dropsite app.
        </p>
        ${decision(true)} ${decision(false)}`,
    );
  }

  app.get("/authorize/app", async (c) => {
    const request = appRequest(c.req.query());
    if (request instanceof Response) return request;
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) {
      const url = new URL(c.req.url);
      return redirect(
        `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
      );
    }
    return htmlResponse(200, appApprovalPage(user, request));
  });

  app.post("/authorize/app", async (c) => {
    const denied = checkOrigin(c);
    if (denied) return denied;
    const fields = await form(c);
    const request = appRequest(fields);
    if (request instanceof Response) return request;
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) {
      const next = `/authorize/app?${new URLSearchParams(fields)}`;
      return redirect(`/login?next=${encodeURIComponent(next)}`);
    }
    const back = (query: Record<string, string>) =>
      redirect(
        `${APP_REDIRECT_URI}?${new URLSearchParams({ ...query, state: request.state })}`,
      );
    if (fields.decision !== "approve") return back({ error: "access_denied" });
    const code = randomToken(32);
    const now = clock();
    await registry.createAppCode(
      {
        codeHash: hashToken(code),
        userId: user.id,
        codeChallenge: request.codeChallenge,
        clientName: request.clientName,
        expiresAt: new Date(
          now.getTime() + config.limits.authorizationCodeSeconds * 1000,
        ).toISOString(),
      },
      { now },
    );
    return back({ code });
  });

  app.all("/auth/*", async (c) => {
    const response = await auth.handle(c.req.raw);
    return response ?? notFoundPage();
  });
}
