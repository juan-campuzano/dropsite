import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { Browser, Page, WebSocketRoute } from "playwright-core";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import {
  browserEnabled,
  contextFor,
  launchChromium,
  signInTo,
} from "../src/chromium.js";
import { config, onAws, repoRoot, siteUrl } from "../src/config.js";
import { deploySite } from "../src/deploy.js";
import {
  invite,
  liveSite,
  signUp,
  siteToken,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";
import { publish, socket, subscriber, ticket } from "../src/realtime.js";

const notes = { kind: "collection", name: "notes" } as const;
const room = { kind: "channel", name: "room" } as const;

const documents = (site: string) =>
  `/sites/${site}/collections/notes/documents`;

async function createNote(
  site: string,
  token: string,
  visibility: "site" | "owner" = "site",
): Promise<string> {
  const res = await api("POST", documents(site), {
    token,
    body: { data: { n: 1 }, visibility },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

const about = (id: string) => (event: any) => event.id === id;

describeProfile("default", "realtime", () => {
  let ana: Person;
  let ben: Person;
  let dee: Person;

  beforeAll(async () => {
    [ana, ben, dee] = await Promise.all([
      signUp("Ana"),
      signUp("Ben"),
      signUp("Dee"),
    ]);
  });

  test("M4-RT-002 an owner document's events reach its owner and the site owner, once each", async () => {
    const site = await liveSite(ana, "signed-in", "m4rt");
    const benToken = await siteToken(ben, site);
    const [forAna, forBen, forDee] = await Promise.all(
      [ana.token, benToken, await siteToken(dee, site)].map((token) =>
        subscriber(site, token, [notes]),
      ),
    );
    const own = await createNote(site, benToken, "owner");
    const path = `${documents(site)}/${own}`;
    await api("PATCH", path, { token: benToken, body: { data: { n: 2 } } });
    await api("DELETE", path, { token: benToken });
    const shared = await createNote(site, benToken);

    for (const [who, expected] of [
      [forAna!, ["created", "updated", "deleted"]],
      [forBen!, ["created", "updated", "deleted"]],
      [forDee!, []],
    ] as const) {
      await who.until(about(shared));
      expect(
        who
          .events()
          .filter((e) => e.event.id === own)
          .map((e) => e.event.type),
      ).toEqual(expected);
      who.close();
    }
  });

  test("M4-RT-004 without a token, tickets and publish answer 401 on a public site", async () => {
    const site = await liveSite(ana, "public", "m4rt");
    const issued = await api("POST", `/sites/${site}/realtime/tickets`, {
      body: { subscriptions: [room] },
    });
    expect(issued.status).toBe(401);
    expect((await publish(site, undefined, "room", 1)).status).toBe(401);
  });

  test("M4-RT-005 a ticket opens its own topics only, and the socket takes no publish", async () => {
    const [site, other] = await Promise.all([
      liveSite(ana, "private", "m4rt"),
      liveSite(ana, "private", "m4rt"),
    ]);
    const issued = await ticket(site, ana.token, [room]);
    const theirs = await ticket(other, ana.token, [room]);
    const forged = `${issued.ticket.slice(0, -2)}${issued.ticket.endsWith("AA") ? "BB" : "AA"}`;
    await expect(socket(issued, forged)).rejects.toThrow("refused");

    const open = await socket(issued);
    const mine = issued.subscriptions[0]!.topics[0]!;
    const notMine = theirs.subscriptions[0]!.topics[0]!;
    expect((await open.subscribe("a", notMine)).type).toBe("subscribe_error");
    expect((await open.subscribe("b", mine, forged)).type).toBe(
      "subscribe_error",
    );
    expect((await open.subscribe("c", mine)).type).toBe("subscribe_success");
    open.send({
      type: "publish",
      id: "d",
      channel: mine,
      events: ['"x"'],
      authorization: { Authorization: issued.ticket },
    });
    // realtime-ws answers `error`, AppSync `publish_error`.
    expect((await open.reply("d")).type).toMatch(/error$/);
    expect(open.messages.filter((m) => m.type === "data")).toEqual([]);
    open.close();
  });

  test("M4-RT-006 a removed member hears nothing more, and the owner keeps receiving", async () => {
    const site = await liveSite(ana, "private", "m4rt");
    await invite(ana, site, ben.email);
    const benToken = await siteToken(ben, site);
    const forBen = await subscriber(site, benToken, [notes, room]);
    const forAna = await subscriber(site, ana.token, [notes, room]);

    const removed = await api(
      "DELETE",
      `/sites/${site}/invites/${encodeURIComponent(ben.email)}`,
      { token: ana.token },
    );
    expect(removed.status).toBe(204);
    for (const who of [forBen, forAna])
      await who.until((e) => e.type === "resubscribe");
    forAna.close();

    const again = await subscriber(site, ana.token, [notes, room]);
    const id = await createNote(site, ana.token);
    expect((await publish(site, ana.token, "room", "hi")).status).toBe(202);
    await again.until(about(id));
    await again.until((e) => e.data === "hi");
    expect(forBen.events().map((e) => e.event)).toEqual([
      { type: "resubscribe" },
    ]);
    const refused = await api("POST", `/sites/${site}/realtime/tickets`, {
      token: benToken,
      body: { subscriptions: [room] },
    });
    expect(refused.status).toBe(403);
    forBen.close();
    again.close();
  });

  test("M4-RT-008 a message too large, one too many or a bad channel delivers nothing", async () => {
    const site = await liveSite(ana, "private", "m4rt");
    const listening = await subscriber(site, ana.token, [room]);
    const code = async (channel: string, data: unknown) => {
      const res = await publish(site, ana.token, channel, data);
      return [res.status, res.body.error.code];
    };
    expect(await code("room", "a".repeat(8 * 1024))).toEqual([
      413,
      "message_too_large",
    ]);
    expect(await code("Room", 1)).toEqual([400, "invalid_channel_name"]);

    // The limit counts by the minute: start where 300 calls fit in one.
    const second = new Date().getSeconds();
    if (second > 30)
      await new Promise((r) => setTimeout(r, (61 - second) * 1000));
    for (let sent = 0; sent < 300; sent += 20) {
      const statuses = await Promise.all(
        Array.from(
          { length: 20 },
          async () => (await publish(site, ana.token, "room", 1)).status,
        ),
      );
      expect(statuses).toEqual(Array(20).fill(202));
    }
    expect(await code("room", 2)).toEqual([429, "rate_limited"]);
    await vi.waitFor(() => expect(listening.events()).toHaveLength(300));
    await new Promise((r) => setTimeout(r, 500));
    expect(listening.events().map((e) => e.event.data)).toEqual(
      Array(300).fill(1),
    );
    listening.close();
  }, 120_000);

  test("M4-RT-009 sites with the same names do not hear each other", async () => {
    const [one, two] = await Promise.all([
      liveSite(ana, "private", "m4rt"),
      liveSite(ana, "private", "m4rt"),
    ]);
    const listening = await subscriber(one, ana.token, [notes, room]);
    const theirs = await createNote(two, ana.token);
    await publish(two, ana.token, "room", "two");
    const mine = await createNote(one, ana.token);
    await publish(one, ana.token, "room", "one");
    await listening.until((e) => e.data === "one");
    await listening.until(about(mine));
    expect(JSON.stringify(listening.events())).not.toContain(theirs);
    expect(JSON.stringify(listening.events())).not.toContain('"two"');
    listening.close();
  });
});

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>rt</title>
<script src="/_ds/sdk.js"></script></head><body></body></html>`;

/** Subscribes in the page, recording into `window.log`, until it is live. */
const watch = (page: Page) =>
  page.evaluate(async () => {
    const w = window as any;
    const log: any[] = (w.log = []);
    w.dropsite.db.collection("notes").subscribe({
      onCreate: (d: any) => log.push(["create", d.id, d.data.n]),
      onUpdate: (d: any) => log.push(["update", d.id, d.data.n]),
      onDelete: (id: string) => log.push(["delete", id]),
      onReconnect: () => log.push(["reconnect"]),
    });
    const channel = w.dropsite.realtime.channel("room");
    channel.subscribe((m: any) => {
      if (m.data === "ready?") w.live = true;
      else log.push(["message", m.data, m.from.id, m.from.name]);
    });
    while (!w.live) {
      await channel.publish("ready?");
      await new Promise((r) => setTimeout(r, 200));
    }
  });

const logged = (page: Page): Promise<unknown[][]> =>
  page.evaluate(() => (window as any).log);

const expectLog = (page: Page, entry: unknown[]) =>
  vi.waitFor(async () => expect(await logged(page)).toContainEqual(entry), {
    timeout: 10_000,
  });

describe.runIf(browserEnabled && config.profile === "default" && !onAws)(
  "realtime in Chromium",
  () => {
    let browser: Browser;
    let ana: Person;
    let ben: Person;
    let site: string;
    const opened: Array<{ close(): Promise<void> }> = [];

    beforeAll(async () => {
      browser = await launchChromium();
      [ana, ben] = await Promise.all([signUp("Ana"), signUp("Ben")]);
      site = uniqueName("sdkrt");
      await deploySite(ana, site, { "index.html": PAGE }, {});
      await invite(ana, site, ben.email);
    });

    afterAll(async () => {
      await browser?.close();
    });

    async function open(person: Person, prepare?: (page: Page) => unknown) {
      const { ctx, page } = await contextFor(browser, person);
      opened.push(ctx);
      await signInTo(page, site, "/");
      await prepare?.(page);
      await page.goto(siteUrl(site));
      return page;
    }

    test("M4-RT-001 a page sees another's documents appear, change and go", async () => {
      const first = await open(ana);
      const second = await open(ben);
      await watch(second);
      const id = await first.evaluate(async () => {
        const d = await (window as any).dropsite.db
          .collection("notes")
          .create({ n: 1 });
        return d.id as string;
      });
      await expectLog(second, ["create", id, 1]);
      await first.evaluate(async (id) => {
        await (window as any).dropsite.db
          .collection("notes")
          .update(id, { n: 2 });
      }, id);
      await expectLog(second, ["update", id, 2]);
      await first.evaluate(async (id) => {
        await (window as any).dropsite.db.collection("notes").delete(id);
      }, id);
      await expectLog(second, ["delete", id]);
    });

    test("M4-RT-003 a message reaches both pages with the sender from the token", async () => {
      const first = await open(ana);
      const second = await open(ben);
      await watch(first);
      await watch(second);
      await first.evaluate(async () => {
        await (window as any).dropsite.realtime
          .channel("room")
          .publish({ x: 1 });
      });
      for (const page of [first, second])
        await expectLog(page, ["message", { x: 1 }, ana.id, "Ana"]);
    });

    test("M4-RT-007 a dropped connection is opened again and onReconnect is called", async () => {
      const sockets: WebSocketRoute[] = [];
      const page = await open(ana, (p) =>
        p.routeWebSocket(/\/v1\/realtime/, (ws) => {
          ws.connectToServer();
          sockets.push(ws);
        }),
      );
      await watch(page);
      await sockets[0]!.close();
      await expectLog(page, ["reconnect"]);
      expect(sockets.length).toBe(2);
      const id = await createNote(site, ana.token);
      await expectLog(page, ["create", id, 1]);
    });
  },
);

/** The files of examples/chat, as deployed by `dropsite deploy`. */
function chatFiles(): Record<string, string> {
  const dir = path.join(repoRoot, "examples", "chat");
  return Object.fromEntries(
    readdirSync(dir).map((name) => [
      name,
      readFileSync(path.join(dir, name), "utf8"),
    ]),
  );
}

describe.runIf(browserEnabled && config.profile === "default" && !onAws)(
  "the chat example in Chromium",
  () => {
    let browser: Browser;

    beforeAll(async () => {
      browser = await launchChromium();
    });

    afterAll(async () => {
      await browser?.close();
    });

    test("M4-CLI-003 two users chat in realtime and ask the AI", async () => {
      const [ana, ben] = await Promise.all([signUp("Ana"), signUp("Ben")]);
      const site = uniqueName("chat");
      await deploySite(ana, site, chatFiles(), {});
      await invite(ana, site, ben.email);
      const on = await api("PATCH", `/sites/${site}`, {
        token: ana.token,
        body: { ai: true },
      });
      expect(on.status).toBe(200);

      const join = async (person: Person) => {
        const { page } = await contextFor(browser, person);
        await signInTo(page, site, "/");
        await page.goto(siteUrl(site));
        await page.waitForSelector("body[data-ready=true]");
        return page;
      };
      const anaPage = await join(ana);
      const benPage = await join(ben);
      const shows = (page: Page, text: string) =>
        page.locator("#messages li", { hasText: text }).first().waitFor();
      const say = async (page: Page, text: string, button = "Send") => {
        await page.fill("#text", text);
        await page.click(`button:has-text("${button}")`);
      };

      // Ben's page read the history after subscribing, so he misses nothing.
      await say(anaPage, "Hello Ben");
      await shows(benPage, "Ana Hello Ben");
      await say(benPage, "Hello Ana");
      await shows(anaPage, "Ben Hello Ana");
      await say(anaPage, "What is a static site?", "Ask AI");
      for (const page of [anaPage, benPage]) {
        await shows(page, "Ana What is a static site?");
        await page
          .locator("#messages li strong", { hasText: /^AI$/ })
          .waitFor();
      }
    });
  },
);
