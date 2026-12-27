/**
 * Settings of the deployment: environment variables, plus the secrets kept as
 * SSM Parameter Store `SecureString` parameters
 * (spec/milestone-3/api.md#settings-and-secrets).
 */
import {
  GetParametersByPathCommand,
  type SSMClient,
} from "@aws-sdk/client-ssm";

export type Env = Record<string, string | undefined>;

/**
 * `env` with every parameter under `env.DROPSITE_SSM_PREFIX` added, each named
 * by the last part of its path: `/dropsite/DATABASE_URL` is `DATABASE_URL`.
 */
export async function withSecrets(
  env: Env,
  ssm: Pick<SSMClient, "send">,
): Promise<Env> {
  const prefix = env.DROPSITE_SSM_PREFIX?.replace(/\/+$/, "");
  if (!prefix) return env;
  const secrets: Env = {};
  let token: string | undefined;
  do {
    const page = await ssm.send(
      new GetParametersByPathCommand({
        Path: prefix,
        WithDecryption: true,
        NextToken: token,
      }),
    );
    for (const parameter of page.Parameters ?? [])
      secrets[parameter.Name!.slice(prefix.length + 1)] = parameter.Value;
    token = page.NextToken;
  } while (token);
  return { ...env, ...secrets };
}

export function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}
