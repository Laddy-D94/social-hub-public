import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@libsql/client";
import { createMemoryClient } from "../db/client.ts";
import { applyMigrations } from "../db/migrate.ts";
import { inboxUpsertDraft } from "../inbox/upsert-draft.ts";
import { normalizeFixtureDoc, type FixtureDoc } from "../normalize/index.ts";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures");

export async function setupDb(): Promise<Client> {
  const db = await createMemoryClient();
  await applyMigrations(db);
  return db;
}

export async function loadFixture(name: string): Promise<FixtureDoc> {
  return JSON.parse(await readFile(join(fixturesDir, name), "utf8")) as FixtureDoc;
}

export async function seedSocialThread(db: Client) {
  const results = await normalizeFixtureDoc(db, await loadFixture("gmail-inbound.json"));
  const first = results[0];
  if (!first?.thread || !first.message) {
    throw new Error("failed to seed social thread from gmail fixture");
  }
  return { account: first.account!, thread: first.thread, message: first.message };
}

export async function seedPendingDraft(db: Client) {
  const seeded = await seedSocialThread(db);
  const draft = await inboxUpsertDraft(db, {
    threadId: seeded.thread.id,
    bodyText: "Sounds good — Saturday 10?",
  });
  return { ...seeded, draft };
}
