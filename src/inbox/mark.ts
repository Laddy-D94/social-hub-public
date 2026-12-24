import type { Client } from "@libsql/client";
import { asThread } from "../db/rows.ts";
import { recordAction } from "../schema/actions.ts";
import type { SiThread, ThreadStatus } from "../schema/types.ts";

export const MARK_OPS = ["mute", "archive", "read", "open"] as const;
export type MarkOp = (typeof MARK_OPS)[number];

export type MarkInput = {
  threadId: string;
  op: MarkOp;
};

export async function inboxMark(db: Client, input: MarkInput): Promise<SiThread> {
  const existing = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [input.threadId],
  });
  if (existing.rows.length === 0) {
    throw new Error(`thread not found: ${input.threadId}`);
  }
  const before = asThread(existing.rows[0]!);
  const now = Date.now();

  let status: ThreadStatus = before.status;
  let unreadCount = before.unread_count;
  if (input.op === "mute") status = "muted";
  if (input.op === "archive") status = "archived";
  if (input.op === "open") status = "open";
  if (input.op === "read") unreadCount = 0;

  await db.execute({
    sql: "UPDATE si_threads SET status = ?, unread_count = ?, updated_at = ? WHERE id = ?",
    args: [status, unreadCount, now, before.id],
  });
  await recordAction(db, {
    action: "thread.marked",
    actor: "social_desk",
    entityType: "thread",
    entityId: before.id,
    accountId: before.account_id,
    payload: { op: input.op, from_status: before.status, to_status: status },
    now,
  });

  const after = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [before.id],
  });
  return asThread(after.rows[0]!);
}
