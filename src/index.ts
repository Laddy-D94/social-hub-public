import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHubClient } from "./db/client.ts";
import { applyMigrations } from "./db/migrate.ts";
import { readHubEnv } from "./env.ts";
import { createDeskServer } from "./mcp/server.ts";

async function main(): Promise<void> {
  const env = readHubEnv();
  const db = createHubClient(env);
  // Once per process. Tool calls do not migrate.
  await applyMigrations(db, { databaseUrl: env.databaseUrl });
  const server = createDeskServer(db, env);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
