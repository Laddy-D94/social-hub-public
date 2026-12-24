import { createClient, type Client, type Config } from "@libsql/client";
import { readHubEnv, type HubEnv } from "../env.ts";

export type { Client };

/** Turso dashboard sometimes copies `turso://`; libSQL clients want `libsql://`. */
export function normalizeDatabaseUrl(url: string): string {
  return url.trim().replace(/^turso:\/\//i, "libsql://");
}

export function createHubClient(env: HubEnv = readHubEnv()): Client {
  const config: Config = { url: normalizeDatabaseUrl(env.databaseUrl) };
  if (env.authToken) {
    config.authToken = env.authToken;
  }
  const client = createClient(config);
  return client;
}

export async function createMemoryClient(): Promise<Client> {
  return createClient({ url: ":memory:" });
}

export async function enableForeignKeys(db: Client): Promise<void> {
  await db.execute("PRAGMA foreign_keys = ON");
}
