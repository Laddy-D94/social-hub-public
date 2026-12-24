import type { Client } from "@libsql/client";
import { asDraft } from "../db/rows.ts";
import { recordAction } from "../schema/actions.ts";
import type { SiDraft } from "../schema/types.ts";

export type RequestSendInput = {
  draftId: string;
  note?: string;
};

export type RequestSendResult = {
  draft: SiDraft;
  queued: true;
  sent: false;
  approved: boolean;
  hint: string;
};

/**
 * Queues Laine approval / send-after-approve.
 * Never calls spoke send(). Never sets approved_at.
 */
export async function inboxRequestSend(db: Client, input: RequestSendInput): Promise<RequestSendResult> {
  const existing = await db.execute({
    sql: "SELECT * FROM si_drafts WHERE id = ?",
    args: [input.draftId],
  });
  if (existing.rows.length === 0) {
    throw new Error(`draft not found: ${input.draftId}`);
  }
  const draft = asDraft(existing.rows[0]!);
  if (draft.status === "cancelled" || draft.status === "rejected" || draft.status === "sent") {
    throw new Error(`cannot request send for draft status=${draft.status}`);
  }

  const now = Date.now();
  const nextStatus = draft.status === "approved" ? draft.status : "pending_review";
  await db.execute({
    sql: `UPDATE si_drafts
          SET send_requested_at = ?,
              status = ?,
              review_note = COALESCE(?, review_note),
              updated_at = ?
          WHERE id = ?`,
    args: [now, nextStatus, input.note ?? null, now, draft.id],
  });
  await recordAction(db, {
    action: "draft.send_requested",
    actor: "social_desk",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: {
      approved_at: draft.approved_at,
      send_requested_at: now,
      auto_approved: false,
      spoke_send_called: false,
      note: input.note ?? null,
    },
    now,
  });

  const after = asDraft(
    (
      await db.execute({
        sql: "SELECT * FROM si_drafts WHERE id = ?",
        args: [draft.id],
      })
    ).rows[0]!,
  );

  return {
    draft: after,
    queued: true,
    sent: false,
    approved: after.approved_at != null,
    hint:
      after.approved_at == null
        ? "queued for Laine — approved_at is still NULL; spoke send() was not called"
        : "send-after-approve queued — spoke send() was not called (Montauk: npm run gmessages:send or npm run telegram:send)",
  };
}
