import type { Client } from "@libsql/client";
import { asDraft, asMessage, asThread } from "../db/rows.ts";
import type { SiDraft, SiMessage, SiThread } from "../schema/types.ts";

export type ThreadBundle = {
  thread: SiThread;
  messages: SiMessage[];
  drafts: SiDraft[];
};

export async function inboxGetThread(db: Client, threadId: string): Promise<ThreadBundle> {
  const threadResult = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [threadId],
  });
  if (threadResult.rows.length === 0) {
    throw new Error(`thread not found: ${threadId}`);
  }
  const thread = asThread(threadResult.rows[0]!);
  if (thread.lane !== "social") {
    throw new Error("thread is not lane=social — Desk only surfaces social");
  }

  const [messages, drafts] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM si_messages
            WHERE thread_id = ?
            ORDER BY COALESCE(received_at, sent_at, created_at) ASC`,
      args: [threadId],
    }),
    db.execute({
      sql: `SELECT * FROM si_drafts
            WHERE thread_id = ?
            ORDER BY updated_at DESC`,
      args: [threadId],
    }),
  ]);

  return {
    thread,
    messages: messages.rows.map(asMessage),
    drafts: drafts.rows.map(asDraft),
  };
}
