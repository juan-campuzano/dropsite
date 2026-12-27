import { describe, expect, test } from "vitest";
import { createApp } from "../src/app.js";
import { readJsonBody } from "../src/body.js";
import { ApiError, DependencyUnavailableError } from "../src/errors.js";
import type { Logger } from "../src/logger.js";
import { testConfig, type ErrorJson } from "./helpers.js";

const MiB = 1024 * 1024;

function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (event, fields) => lines.push(JSON.stringify({ event, ...fields })),
    error: (event, fields) => lines.push(JSON.stringify({ event, ...fields })),
  };
}

function appWithTestRoutes(logger?: Logger) {
  const config = testConfig();
  return createApp({
    config,
    logger,
    routes: (api) => {
      api.get("/me", (c) => c.json({ id: "usr_1", name: "Ana" }));
      api.post("/echo", async (c) =>
        c.json({
          body: await readJsonBody(c, config.limits.maxRequestBodyBytes),
        }),
      );
      api.get("/rate", () => {
        throw new ApiError("rate_limited", "Slow down.", {
          headers: { "Retry-After": "7" },
        });
      });
      api.get("/boom", () => {
        throw new Error("database password is hunter2");
      });
      api.put("/uploads/:token", (c) => c.body(null, 204));
      api.get("/down", () => {
        throw new DependencyUnavailableError(
          new Error("compute time quota exceeded"),
        );
      });
    },
  });
}

async function expectErrorShape(
  res: Response,
  code: string,
): Promise<ErrorJson> {
  expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  const body = (await res.json()) as ErrorJson;
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(body.error.requestId).toMatch(/^req_/);
  expect(body.error.requestId).toBe(res.headers.get("x-request-id"));
  return body;
}

describe("API skeleton", () => {
  test("M1-AUTH-005 API responses carry Cache-Control: no-store and X-Request-Id", async () => {
    const app = appWithTestRoutes();
    for (const path of ["/v1/me", "/v1/nope", "/healthz"]) {
      const res = await app.request(path);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-request-id")).toMatch(
        /^req_[A-Za-z0-9_-]{20}$/,
      );
    }
  });

  test("request ids are unique per request", async () => {
    const app = appWithTestRoutes();
    const ids = new Set<string | null>();
    for (let i = 0; i < 20; i++)
      ids.add((await app.request("/v1/me")).headers.get("x-request-id"));
    expect(ids.size).toBe(20);
  });

  test("M1-LIMIT-008 error bodies have code, message and requestId equal to X-Request-Id", async () => {
    const app = appWithTestRoutes();
    await expectErrorShape(
      await app.request("/v1/does-not-exist"),
      "not_found",
    );
    await expectErrorShape(
      await app.request("/v1/me", { method: "DELETE" }),
      "method_not_allowed",
    );
    await expectErrorShape(await app.request("/v1/rate"), "rate_limited");
    await expectErrorShape(await app.request("/v1/boom"), "internal_error");
    await expectErrorShape(
      await app.request("/v1/echo", { method: "POST", body: "{not json" }),
      "invalid_request",
    );
  });

  test("unknown routes answer 404 not_found", async () => {
    const res = await appWithTestRoutes().request("/v1/nothing/here");
    expect(res.status).toBe(404);
    await expectErrorShape(res, "not_found");
  });

  test("a known route with another method answers 405 with Allow", async () => {
    const res = await appWithTestRoutes().request("/v1/me", { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    await expectErrorShape(res, "method_not_allowed");
  });

  test("ApiError headers reach the response", async () => {
    const res = await appWithTestRoutes().request("/v1/rate");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
  });

  test("unexpected errors answer 500 internal_error without internals", async () => {
    const res = await appWithTestRoutes().request("/v1/boom");
    expect(res.status).toBe(500);
    const body = await expectErrorShape(res, "internal_error");
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });

  test("M1-LIMIT-004 a request body over 4 MiB answers 413 payload_too_large", async () => {
    const app = appWithTestRoutes();
    const big = JSON.stringify({ pad: "x".repeat(4 * MiB) });
    const declared = await app.request("/v1/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: big,
    });
    expect(declared.status).toBe(413);
    await expectErrorShape(declared, "payload_too_large");

    // Without Content-Length (streamed body), the limit still applies.
    const encoder = new TextEncoder();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 6 * MiB) return controller.close();
        sent += 64 * 1024;
        controller.enqueue(encoder.encode("x".repeat(64 * 1024)));
      },
    });
    const streamed = await app.request("/v1/echo", {
      method: "POST",
      body: stream,
      // @ts-expect-error Node's fetch needs duplex for streamed bodies.
      duplex: "half",
    });
    expect(streamed.status).toBe(413);
    await expectErrorShape(streamed, "payload_too_large");
    // The rest of the body is dropped in the background, so the connection
    // can be reused behind a reverse proxy.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toBeGreaterThan(6 * MiB);
  });

  test("a body of exactly 4 MiB is accepted", async () => {
    const pad = "x".repeat(4 * MiB - '{"pad":""}'.length);
    const res = await appWithTestRoutes().request("/v1/echo", {
      method: "POST",
      body: JSON.stringify({ pad }),
    });
    expect(res.status).toBe(200);
  });

  test("GET /healthz answers 200 when every check passes", async () => {
    const app = createApp({
      config: testConfig(),
      healthChecks: [async () => {}],
    });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("GET /healthz answers 503 when a check fails or hangs", async () => {
    const failing = createApp({
      config: testConfig(),
      healthChecks: [
        async () => {},
        async () => Promise.reject(new Error("db down")),
      ],
    });
    const res = await failing.request("/healthz");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });

    const hanging = createApp({
      config: testConfig(),
      healthTimeoutMs: 20,
      healthChecks: [() => new Promise(() => {})],
    });
    expect((await hanging.request("/healthz")).status).toBe(503);
  });

  test("logs never contain Authorization headers, tokens or upload tokens", async () => {
    const logger = recordingLogger();
    const app = appWithTestRoutes(logger);
    const pat = "ds_pat_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await app.request("/v1/me?token=secret-query", {
      headers: { Authorization: `Bearer ${pat}` },
    });
    await app.request("/v1/uploads/eyJ.upload-token-value.sig", {
      method: "PUT",
      body: "",
    });
    await app.request("/v1/boom", {
      headers: { Authorization: `Bearer ${pat}` },
    });
    const all = logger.lines.join("\n");
    expect(logger.lines.length).toBeGreaterThanOrEqual(3);
    expect(all).not.toContain(pat);
    expect(all).not.toContain("upload-token-value");
    expect(all).not.toContain("secret-query");
    expect(all).not.toMatch(/authorization/i);
    expect(all).toContain("/v1/uploads/[redacted]");
  });
});

test("M3-API-007 an unavailable dependency answers 503 without its details", async () => {
  const logger = recordingLogger();
  const res = await appWithTestRoutes(logger).request("/v1/down");
  expect(res.status).toBe(503);
  expect(res.headers.get("retry-after")).toBe("60");
  const body = await expectErrorShape(res, "service_unavailable");
  expect(body.error.message).not.toContain("quota");
  expect(logger.lines.join()).toContain("dependency_unavailable");
});
