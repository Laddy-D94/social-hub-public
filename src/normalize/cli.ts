import { mkdir } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHubClient } from "../db/client.ts";
import { assertMigrationsCurrent } from "../db/migrate.ts";
import { ensureDatabaseUrl, readHubEnv } from "../env.ts";
import { normalizeFixtureDoc, type FixtureDoc } from "./index.ts";

async function main(): Promise<void> {
  const pathArg = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
  if (!pathArg) {
    console.error("usage: npm run normalize:fixture -- fixtures/gmail-inbound.json");
    process.exit(2);
  }

  ensureDatabaseUrl();
  const env = readHubEnv();
  if (env.databaseUrl.startsWith("file:")) {
    const filePath = env.databaseUrl.replace(/^file:/, "");
    if (filePath !== ":memory:") {
      await mkdir(dirname(resolve(filePath)), { recursive: true });
    }
  }

  const raw = await readFile(resolve(pathArg), "utf8");
  const doc = JSON.parse(raw) as FixtureDoc;
  const db = createHubClient(env);
  try {
    await assertMigrationsCurrent(db);
    const results = await normalizeFixtureDoc(db, doc);
    const summary = {
      fixture: pathArg,
      inserted: results.filter((r) => r.inserted).length,
      duplicate: results.filter((r) => !r.inserted && !r.dropped).length,
      dropped: results.filter((r) => r.dropped).length,
      lanes: Object.fromEntries(
        results.map((r) => [r.message?.spoke_message_key ?? r.ruleName ?? "n/a", r.lane]),
      ),
      results: results.map((r) => ({
        inserted: r.inserted,
        dropped: r.dropped,
        lane: r.lane,
        rule: r.ruleName,
        account_id: r.account?.id,
        thread_id: r.thread?.id,
        message_id: r.message?.id,
        spoke_message_key: r.message?.spoke_message_key,
      })),
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
