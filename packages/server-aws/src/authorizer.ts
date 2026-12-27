/**
 * The Lambda authorizer of the AppSync Events API. It reads the one secret it
 * needs, the key tickets are signed with, and no database.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  createAppsyncAuthorizer,
  type AuthorizerEvent,
} from "@dropsite/adapter-realtime-appsync";
import { required } from "./settings.js";

async function start() {
  const name = required(process.env, "DROPSITE_TICKET_KEY_PARAMETER");
  const { Parameter } = await new SSMClient({}).send(
    new GetParameterCommand({ Name: name, WithDecryption: true }),
  );
  if (!Parameter?.Value) throw new Error(`${name} is empty.`);
  return createAppsyncAuthorizer({ authSecret: Parameter.Value });
}

let authorizer: ReturnType<typeof start> | undefined;

export const handler = async (event: AuthorizerEvent) => {
  // A failed start is tried again on the next call.
  authorizer ??= start().catch((error: unknown) => {
    authorizer = undefined;
    throw error;
  });
  return (await authorizer)(event);
};
