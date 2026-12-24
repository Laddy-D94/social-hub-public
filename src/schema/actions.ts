import { ulid } from "ulid";
import type { Client } from "@libsql/client";
import type { ActionName, Actor, EntityType } from "./types.ts";

export type RecordActionInput = {
  action: ActionName;
  actor: Actor;
  entityType?: EntityType;
  entityId?: string;
  accountId?: string;
  payload?: unknown;
  now?: number;
};

export async function recordAction(db: Client, input: RecordActionInput): Promise<string> {
  const id = ulid();
  const createdAt = input.now ?? Date.now();
  await db.execute({
    sql: `INSERT INTO si_actions (
      id, action, entity_type, entity_id, account_id, payload_json, actor, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      input.action,
      input.entityType ?? null,
      input.entityId ?? null,
      input.accountId ?? null,
      input.payload === undefined ? null : JSON.stringify(input.payload),
      input.actor,
      createdAt,
    ],
  });
  return id;
}
