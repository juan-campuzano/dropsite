/** Calls of the AI proxy (spec/milestone-4/ai.md), for its criteria. */
import { expect } from "vitest";
import type { TestUser } from "./admin.js";
import { api } from "./api.js";
import { config } from "./config.js";
import { liveSite } from "./people.js";

/** A live site of `owner` with AI turned on. */
export async function aiSite(
  owner: TestUser,
  visibility: "private" | "signed-in" | "public" = "private",
): Promise<string> {
  const site = await liveSite(owner, visibility, "m4");
  const res = await api("PATCH", `/sites/${site}`, {
    token: owner.token,
    body: { ai: true },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.ai).toBe(true);
  return site;
}

export const user = (content: string) => ({
  messages: [{ role: "user", content }],
});

/** The raw answer of `POST /sites/{site}/ai/chat`. */
export function chat(
  site: string,
  token: string | undefined,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${config.apiUrl}/sites/${site}/ai/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
}

/** The server-sent events of a finished stream. */
export const events = (text: string): Array<{ event: string; data: any }> =>
  [...text.matchAll(/^event: (\w+)\ndata: (.*)$/gm)].map(([, event, data]) => ({
    event: event!,
    data: JSON.parse(data!),
  }));

export const usage = (site: string, token: string) =>
  api("GET", `/sites/${site}/ai/usage`, { token });

/** What the fake model saw of the requests that carried `marker`. */
export async function seen(
  marker: string,
): Promise<{ requests: number; aborted: number }> {
  const res = await fetch(
    `${config.fakeAi}/seen?marker=${encodeURIComponent(marker)}`,
  );
  return (await res.json()) as { requests: number; aborted: number };
}

export const marker = () => `m${Math.random().toString(36).slice(2, 10)}`;
