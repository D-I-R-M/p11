import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

/**
 * Secrets live in SSM Parameter Store as SecureString and are read at runtime.
 * They never appear in the repo, the CloudFormation template, or Lambda environment variables.
 * A short in-memory cache lets you rotate a key without redeploying.
 */
const ssm = new SSMClient({});
const cache = new Map<string, { value: string; at: number }>();
const TTL_MS = 5 * 60_000;

export async function getSecret(name: string): Promise<string> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = out.Parameter?.Value;
  if (!value) throw new Error(`Secret ${name} is empty`);
  cache.set(name, { value, at: Date.now() });
  return value;
}

/** Returns undefined when the parameter does not exist (optional secrets). */
export async function getOptionalSecret(name: string): Promise<string | undefined> {
  try {
    return await getSecret(name);
  } catch (e) {
    if (e instanceof Error && e.name === "ParameterNotFound") return undefined;
    throw e;
  }
}
