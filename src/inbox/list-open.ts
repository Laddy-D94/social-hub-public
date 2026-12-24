import type { Client } from "@libsql/client";
import { asThread } from "../db/rows.ts";
import type { SiThread } from "../schema/types.ts";

export type ListOpenInput = {
  limit?: number;
  unreadOnly?: boolean;
};

export async function inboxListOpen(db: Client, input: ListOpenInput = {}): Promise<SiThread[]> {
  const limit = clamp(input.limit ?? 50, 1, 100);
  const unreadClause = input.unreadOnly ? "AND unread_count > 0" : "";
  const result = await db.execute({
    sql: `SELECT * FROM si_threads
          WHERE status = 'open' AND lane = 'social'
          ${unreadClause}
          ORDER BY unread_count DESC, COALESCE(last_inbound_at, updated_at) DESC
          LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(asThread);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
