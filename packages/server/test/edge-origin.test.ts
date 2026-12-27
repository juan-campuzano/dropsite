import { describe, expect, test } from "vitest";
import { requestFromEdge } from "../src/edge-origin.js";

const options = {
  originSecret: "origin-secret-0123456789",
  apiOrigin: "https://api.example.com",
};
const fromLambda = (headers: Record<string, string>, init: RequestInit = {}) =>
  new Request("https://abc.lambda-url.on.aws/_ds/files/a/b?x=1", {
    ...init,
    headers,
  });

describe("requests from the edge (spec/milestone-3/edge.md#protecting-the-origins)", () => {
  test("a request without the secret, or with another, is refused", () => {
    expect(requestFromEdge(fromLambda({}), options)).toBeNull();
    expect(
      requestFromEdge(
        fromLambda({ "x-dropsite-origin-secret": "guess" }),
        options,
      ),
    ).toBeNull();
    expect(
      requestFromEdge(fromLambda({ "x-dropsite-origin-secret": "" }), {
        ...options,
        originSecret: "",
      }),
    ).toBeNull();
  });

  test("the viewer's host and address replace what the client sent", () => {
    const request = requestFromEdge(
      fromLambda({
        "x-dropsite-origin-secret": options.originSecret,
        "x-dropsite-host": "my-site.apps.example.com",
        "x-dropsite-client-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.1, 203.0.113.7",
        "x-forwarded-host": "evil.example.net",
        cookie: "a=b",
      }),
      options,
    )!;
    expect(request.url).toBe(
      "https://my-site.apps.example.com/_ds/files/a/b?x=1",
    );
    expect(Object.fromEntries(request.headers)).toEqual({
      host: "my-site.apps.example.com",
      "x-forwarded-for": "203.0.113.7",
      cookie: "a=b",
    });
  });

  test("without a viewer host the request is for the API, and the body passes", async () => {
    const request = requestFromEdge(
      fromLambda(
        { "x-dropsite-origin-secret": options.originSecret },
        { method: "POST", body: "payload" },
      ),
      options,
    )!;
    expect(new URL(request.url).host).toBe("api.example.com");
    expect(request.headers.get("x-forwarded-for")).toBeNull();
    expect(request.method).toBe("POST");
    expect(await request.text()).toBe("payload");
  });
});
