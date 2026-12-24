import type { Client } from "@libsql/client";
import { mapGmailFixture } from "../spokes/gmail/adapter.ts";
import type { GmailFixture } from "../spokes/gmail/types.ts";
import { mapGmessagesFixture } from "../spokes/gmessages/adapter.ts";
import type { GmessagesFixture } from "../spokes/gmessages/types.ts";
import { getSpoke, isRegisteredSpoke } from "../spokes/registry.ts";
import { mapTelegramFixture } from "../spokes/telegram/adapter.ts";
import type { TelegramFixture } from "../spokes/telegram/types.ts";
import { mapXFixture } from "../spokes/x/adapter.ts";
import type { XFixture } from "../spokes/x/types.ts";
import type { CanonicalInbound } from "./canonical.ts";
import { upsertCanonical, type NormalizeResult } from "./upsert.ts";

export type SpokeFixture = GmailFixture | XFixture | TelegramFixture | GmessagesFixture;

export type FixtureDoc =
  | SpokeFixture
  | { spoke?: string; items: Array<SpokeFixture> }
  | Array<SpokeFixture>;

export async function normalizeFixtureDoc(db: Client, doc: FixtureDoc): Promise<NormalizeResult[]> {
  const fixtures = flatten(doc);
  const results: NormalizeResult[] = [];
  for (const fixture of fixtures) {
    for (const item of toCanonical(fixture)) {
      results.push(await upsertCanonical(db, item));
    }
  }
  return results;
}

export function toCanonical(fixture: SpokeFixture): CanonicalInbound[] {
  const spoke = inferSpoke(fixture);
  if (!isRegisteredSpoke(spoke)) {
    const parked = spoke === "android_notif" ? ` (${spoke} stays parked)` : "";
    throw new Error(`unsupported spoke: ${String(spoke)}${parked}`);
  }
  if (spoke === "gmail") return mapGmailFixture(fixture as GmailFixture);
  if (spoke === "x") return mapXFixture(fixture as XFixture);
  if (spoke === "telegram") return mapTelegramFixture(fixture as TelegramFixture);
  if (spoke === "gmessages") return mapGmessagesFixture(fixture as GmessagesFixture);
  throw new Error(`unsupported spoke: ${spoke} (phase=${getSpoke(spoke).phase})`);
}

function inferSpoke(fixture: SpokeFixture): string {
  if (fixture.spoke) return fixture.spoke;
  if ("conversation" in fixture || "conversations" in fixture) return "gmessages";
  if ("dialog" in fixture) return "telegram";
  if ("message" in fixture || "thread" in fixture) return "gmail";
  if ("post" in fixture || "posts" in fixture || "data" in fixture) return "x";
  throw new Error("cannot infer spoke from fixture");
}

function flatten(doc: FixtureDoc): Array<SpokeFixture> {
  if (Array.isArray(doc)) return doc;
  if ("items" in doc && Array.isArray(doc.items)) return doc.items;
  return [doc as SpokeFixture];
}

export { upsertCanonical } from "./upsert.ts";
export type { NormalizeResult } from "./upsert.ts";
export type { CanonicalInbound } from "./canonical.ts";
