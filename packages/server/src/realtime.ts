/**
 * Realtime (spec/milestone-4/realtime.md): the topics of a site, the signed
 * tickets that open subscriptions, and publishing. The Docker server and the
 * AWS authorizer both check tickets with `createRealtimeTickets`, so they
 * accept the same ones.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { deriveKey } from "./keys.js";
import type { Logger } from "./logger.js";
import type { Realtime, SiteRecord } from "./ports.js";

export const TICKET_PREFIX = "ds_rt_";
export const TICKET_SECONDS = 300;
export const MAX_SUBSCRIPTIONS = 20;
/** Publishing is given this long before a request stops waiting for it. */
export const PUBLISH_TIMEOUT_MS = 2000;

const hash = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);

type Site = Pick<SiteRecord, "id" | "realtimeEpoch">;

/** Where the server tells a site's subscribers to ask for new topics. */
export const controlTopic = (site: Pick<SiteRecord, "id">) =>
  `/ds/${hash(site.id)}/control`;

/** A data topic: it changes with the site's epoch. */
const dataTopic = (
  site: Site,
  kind: "collection" | "user" | "owners" | "channel",
  name: string,
  userId: string | null = null,
) =>
  `/ds/${hash(`${site.id}:${site.realtimeEpoch}`)}/${hash(JSON.stringify([kind, name, userId]))}`;

/** Events of the collection's `site` documents. */
export const collectionTopic = (site: Site, collection: string) =>
  dataTopic(site, "collection", collection);
/** Events of one user's `owner` documents in the collection. */
export const userTopic = (site: Site, collection: string, userId: string) =>
  dataTopic(site, "user", collection, userId);
/** Events of every `owner` document in the collection, for the site's owner. */
export const ownersTopic = (site: Site, collection: string) =>
  dataTopic(site, "owners", collection);
export const channelTopic = (site: Site, channel: string) =>
  dataTopic(site, "channel", channel);

export interface TicketClaims {
  /** The topics the ticket subscribes to. */
  topics: string[];
  /** Who it was issued to. */
  user: string;
  exp: number;
}

export function createRealtimeTickets(authSecret: string) {
  const key = deriveKey(authSecret, "dropsite realtime ticket v1");
  const sign = (payload: string) =>
    createHmac("sha256", key).update(payload, "utf8").digest("base64url");

  return {
    /**
     * `ds_rt_<payload>.<signature>`: `topics` for `user` until `exp`
     * (seconds).
     */
    sign(claims: TicketClaims): string {
      const payload = Buffer.from(
        JSON.stringify({
          topics: claims.topics,
          user: claims.user,
          exp: claims.exp,
        }),
      ).toString("base64url");
      return `${TICKET_PREFIX}${payload}.${sign(payload)}`;
    },

    /** The claims of a well-signed ticket that has not expired, or null. */
    verify(ticket: unknown, now: Date): TicketClaims | null {
      if (
        typeof ticket !== "string" ||
        !ticket.startsWith(TICKET_PREFIX) ||
        ticket.length > 8192
      )
        return null;
      const [payload, signature, more] = ticket
        .slice(TICKET_PREFIX.length)
        .split(".");
      if (!payload || !signature || more !== undefined) return null;
      const expected = Buffer.from(sign(payload));
      const given = Buffer.from(signature);
      if (expected.length !== given.length || !timingSafeEqual(expected, given))
        return null;
      // Signed by this server, so it has the shape `sign` gave it.
      const claims = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as TicketClaims;
      return claims.exp > Math.floor(now.getTime() / 1000) ? claims : null;
    },
  };
}

export type RealtimeTickets = ReturnType<typeof createRealtimeTickets>;

export function createPublisher(deps: {
  realtime: Realtime | undefined;
  logger: Logger;
}) {
  const { realtime, logger } = deps;

  /** Publishes `event` on each topic. False when one of them failed. */
  async function publish(topics: string[], event: unknown): Promise<boolean> {
    if (!realtime) return false;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Publishing timed out.")),
        PUBLISH_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([
        Promise.all(topics.map((topic) => realtime.publish(topic, event))),
        late,
      ]);
      return true;
    } catch (error) {
      logger.error("realtime_publish_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled: realtime !== undefined,
    publish,
    /**
     * Tells a site's subscribers to ask again, after someone's access was
     * taken away. The registry has already raised the epoch with that change,
     * so nobody who asks is given the old topics.
     */
    async revoke(siteId: string): Promise<void> {
      const word = () =>
        publish([controlTopic({ id: siteId })], { type: "resubscribe" });
      // Tried twice: subscribers that miss it would hear nothing more.
      if (!(await word())) await word();
    },
  };
}

export type Publisher = ReturnType<typeof createPublisher>;
