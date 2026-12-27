/**
 * Tickets to subscribe, and channel messages (spec/milestone-4/realtime.md).
 * Both need a signed-in caller, also on public sites.
 */
import type { Context } from "hono";
import { siteAccess } from "../access.js";
import type { ApiApp, AppEnv } from "../app.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { isJsonObject, isValidCollectionName } from "../documents.js";
import { ApiError } from "../errors.js";
import type { Realtime, Registry, User } from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import {
  channelTopic,
  collectionTopic,
  controlTopic,
  createRealtimeTickets,
  MAX_SUBSCRIPTIONS,
  ownersTopic,
  TICKET_SECONDS,
  userTopic,
  type Publisher,
} from "../realtime.js";
import { resolveSiteCaller, type SiteCaller } from "./documents.js";

export const MAX_MESSAGE_BYTES = 8 * 1024;

export interface RealtimeDependencies {
  config: Config;
  registry: Registry;
  clock: () => Date;
  rateLimits: RateLimiter;
  publisher: Publisher;
  realtime?: Realtime;
}

function invalid(message: string, field: string): ApiError {
  return new ApiError("invalid_request", message, { details: { field } });
}

function unavailable(): ApiError {
  return new ApiError(
    "realtime_unavailable",
    "Realtime is not available on this instance.",
  );
}

function channelName(name: unknown): string {
  if (typeof name !== "string" || !isValidCollectionName(name)) {
    throw new ApiError(
      "invalid_channel_name",
      "Channel names are 1 to 63 characters: lowercase letters, digits, _ and -, starting with a letter.",
    );
  }
  return name;
}

type Subscription = { kind: "collection" | "channel"; name: string };

function parseSubscriptions(body: unknown): Subscription[] {
  if (
    !isJsonObject(body) ||
    Object.keys(body).some((key) => key !== "subscriptions") ||
    !Array.isArray(body.subscriptions) ||
    body.subscriptions.length === 0
  ) {
    throw invalid(
      "The body is {subscriptions: [{kind, name}]}.",
      "subscriptions",
    );
  }
  if (body.subscriptions.length > MAX_SUBSCRIPTIONS) {
    throw new ApiError(
      "too_many_subscriptions",
      `A ticket holds at most ${MAX_SUBSCRIPTIONS} subscriptions.`,
      { details: { max: MAX_SUBSCRIPTIONS } },
    );
  }
  return body.subscriptions.map((item: unknown) => {
    if (
      !isJsonObject(item) ||
      Object.keys(item).some((key) => key !== "kind" && key !== "name") ||
      (item.kind !== "collection" && item.kind !== "channel")
    ) {
      throw invalid("Each subscription is {kind, name}.", "subscriptions");
    }
    if (item.kind === "channel")
      return { kind: item.kind, name: channelName(item.name) };
    if (typeof item.name !== "string" || !isValidCollectionName(item.name)) {
      throw new ApiError(
        "invalid_collection_name",
        "Collection names are 1 to 63 characters: lowercase letters, digits, _ and -, starting with a letter.",
      );
    }
    return { kind: item.kind, name: item.name };
  });
}

/** `POST /sites/{site}/realtime/tickets` and `.../channels/{channel}/messages`. */
export function realtimeRoutes(api: ApiApp, deps: RealtimeDependencies): void {
  const { config, clock, rateLimits, publisher } = deps;
  const realtime = deps.realtime;
  const tickets = createRealtimeTickets(config.authSecret);

  async function caller(
    c: Context<AppEnv>,
  ): Promise<SiteCaller & { user: User }> {
    const resolved = await resolveSiteCaller(c, deps, { write: true });
    const user = resolved.user!;
    // The topics come from the site as just read. Access is checked again
    // after that read, so that someone removed meanwhile is never handed the
    // topics their removal created.
    if (
      c.get("token").kind === "site" &&
      (await siteAccess(deps.registry, resolved.site, user)) !== "allowed"
    ) {
      throw new ApiError(
        "site_access_denied",
        "You no longer have access to this site. Sign in to it again.",
      );
    }
    return { ...resolved, user };
  }

  api.post("/sites/:site/realtime/tickets", async (c) => {
    const { site, user, scope } = await caller(c);
    if (!realtime) throw unavailable();
    const subscriptions = parseSubscriptions(
      await readJsonBody(c, config.limits.maxRequestBodyBytes),
    ).map(({ kind, name }) => ({
      kind,
      name,
      topics:
        kind === "channel"
          ? [channelTopic(site, name)]
          : [
              collectionTopic(site, name),
              scope.isSiteOwner
                ? ownersTopic(site, name)
                : userTopic(site, name, user.id),
            ],
    }));
    const control = controlTopic(site);
    const exp = Math.floor(clock().getTime() / 1000) + TICKET_SECONDS;
    const ticket = tickets.sign({
      topics: [control, ...subscriptions.flatMap((s) => s.topics)],
      user: user.id,
      exp,
    });
    return c.json(
      {
        ...realtime.endpoint(),
        ticket,
        expiresAt: new Date(exp * 1000).toISOString(),
        control,
        subscriptions,
      },
      201,
    );
  });

  api.post("/sites/:site/channels/:channel/messages", async (c) => {
    const { site, user } = await caller(c);
    if (!realtime) throw unavailable();
    const channel = channelName(c.req.param("channel"));
    const body = await readJsonBody(c, config.limits.maxRequestBodyBytes);
    if (
      !isJsonObject(body) ||
      Object.keys(body).some((key) => key !== "data") ||
      body.data === undefined
    ) {
      throw invalid("The body is {data}.", "data");
    }
    const size = Buffer.byteLength(JSON.stringify(body.data), "utf8");
    if (size > MAX_MESSAGE_BYTES) {
      throw new ApiError(
        "message_too_large",
        `The message is ${size} bytes; the maximum is ${MAX_MESSAGE_BYTES}.`,
        { details: { max: MAX_MESSAGE_BYTES, actual: size } },
      );
    }
    await rateLimits.publish(user.id, site.id);
    const published = await publisher.publish([channelTopic(site, channel)], {
      data: body.data,
      from: { id: user.id, name: user.name },
      at: clock().toISOString(),
    });
    if (!published) throw unavailable();
    return c.body(null, 202);
  });
}
