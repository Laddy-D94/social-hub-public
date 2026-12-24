import { ulid } from "ulid";
import type { Client } from "@libsql/client";
import { asDraft, asThread } from "../db/rows.ts";
import { recordAction } from "../schema/actions.ts";
import type { DraftAuthor, SiDraft } from "../schema/types.ts";

export type UpsertDraftInput = {
  threadId: string;
  draftId?: string;
  bodyText: string;
  inReplyToMessageId?: string;
  createdBy?: DraftAuthor;
  reviewNote?: string;
};

export async function inboxUpsertDraft(db: Client, input: UpsertDraftInput): Promise<SiDraft> {
  const bodyText = input.bodyText.trim();
  if (!bodyText) {
    throw new Error("body_text is required");
  }

  const threadResult = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [input.threadId],
  });
  if (threadResult.rows.length === 0) {
    throw new Error(`thread not found: ${input.threadId}`);
  }
  const thread = asThread(threadResult.rows[0]!);
  const now = Date.now();

  if (input.draftId) {
    const existing = await db.execute({
      sql: "SELECT * FROM si_drafts WHERE id = ? AND thread_id = ?",
      args: [input.draftId, input.threadId],
    });
    if (existing.rows.length === 0) {
      throw new Error(`draft not found: ${input.draftId}`);
    }
    const draft = asDraft(existing.rows[0]!);
    if (draft.approved_at != null) {
      throw new Error("cannot edit a draft after Laine approved it (approved_at IS NOT NULL)");
    }
    await db.execute({
      sql: `UPDATE si_drafts
            SET body_text = ?,
                in_reply_to_message_id = COALESCE(?, in_reply_to_message_id),
                review_note = COALESCE(?, review_note),
                status = 'pending_review',
                approved_at = NULL,
                approved_by = NULL,
                updated_at = ?
            WHERE id = ?`,
      args: [
        bodyText,
        input.inReplyToMessageId ?? null,
        input.reviewNote ?? null,
        now,
        draft.id,
      ],
    });
    await recordAction(db, {
      action: "draft.upserted",
      actor: "social_desk",
      entityType: "draft",
      entityId: draft.id,
      accountId: draft.account_id,
      payload: { thread_id: thread.id, edited: true },
      now,
    });
    return loadDraft(db, draft.id);
  }

  const id = ulid();
  await db.execute({
    sql: `INSERT INTO si_drafts (
      id, thread_id, account_id, in_reply_to_message_id, body_text, status,
      created_by, review_note, approved_at, approved_by, send_requested_at,
      spoke_send_result_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending_review', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    args: [
      id,
      thread.id,
      thread.account_id,
      input.inReplyToMessageId ?? null,
      bodyText,
      input.createdBy ?? "social_desk",
      input.reviewNote ?? null,
      now,
      now,
    ],
  });
  await recordAction(db, {
    action: "draft.upserted",
    actor: "social_desk",
    entityType: "draft",
    entityId: id,
    accountId: thread.account_id,
    payload: { thread_id: thread.id, edited: false },
    now,
  });
  return loadDraft(db, id);
}

async function loadDraft(db: Client, id: string): Promise<SiDraft> {
  const result = await db.execute({
    sql: "SELECT * FROM si_drafts WHERE id = ?",
    args: [id],
  });
  return asDraft(result.rows[0]!);
}
