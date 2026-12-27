/**
 * Realtime on AWS AppSync Events (spec/milestone-4/realtime.md#adapters): the
 * API publishes with its IAM role, and subscribers connect to AppSync with a
 * ticket that the authorizer below checks, without a database.
 */
import { createRealtimeTickets, type Realtime } from "@dropsite/server";
import { AwsClient } from "aws4fetch";

/** The API's role, as Lambda passes it to the function. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface RealtimeAppsyncOptions {
  /** The Event API's HTTP domain, without a scheme. */
  httpDomain: string;
  /** The Event API's real-time domain, without a scheme. */
  realtimeDomain: string;
  region: string;
  credentials(): AwsCredentials;
  fetch?: typeof fetch;
}

export function createRealtimeAppsyncAdapter(
  options: RealtimeAppsyncOptions,
): Realtime {
  const send = options.fetch ?? fetch;
  return {
    endpoint: () => ({
      url: `wss://${options.realtimeDomain}/event/realtime`,
      host: options.httpDomain,
    }),
    async publish(topic, event) {
      const signer = new AwsClient({
        ...options.credentials(),
        service: "appsync",
        region: options.region,
      });
      const request = await signer.sign(`https://${options.httpDomain}/event`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: topic,
          events: [JSON.stringify(event)],
        }),
      });
      const res = await send(request);
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`AppSync answered ${res.status} to a publish.`);
      }
      const { failed } = (await res.json()) as { failed?: unknown[] };
      if (failed?.length) throw new Error("AppSync did not take the event.");
    },
  };
}

/** What AppSync asks a Lambda authorizer. */
export interface AuthorizerEvent {
  authorizationToken?: string;
  requestContext?: { operation?: string; channel?: string | null };
}

/**
 * The Event API's Lambda authorizer: a ticket connects, and subscribes to the
 * topics it lists. Nothing may publish with one.
 */
export function createAppsyncAuthorizer(options: {
  authSecret: string;
  clock?: () => Date;
}) {
  const tickets = createRealtimeTickets(options.authSecret);
  const clock = options.clock ?? (() => new Date());
  return (event: AuthorizerEvent) => {
    const claims = tickets.verify(event.authorizationToken, clock());
    const { operation, channel } = event.requestContext ?? {};
    const isAuthorized =
      claims !== null &&
      (operation === "EVENT_CONNECT" ||
        (operation === "EVENT_SUBSCRIBE" &&
          typeof channel === "string" &&
          claims.topics.includes(channel)));
    // Never cached: a ticket stops working when it expires.
    return { isAuthorized, ttlOverride: 0 };
  };
}
