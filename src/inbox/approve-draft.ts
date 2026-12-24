import type { Client } from "@libsql/client";
import { asDraft } from "../db/rows.ts";
import { recordAction } from "../schema/actions.ts";
import type { SiDraft } from "../schema/types.ts";

export type ApproveDraftInput = {
  draftId: string;
  approvedBy?: string;
  note?: string;
};

export type ApproveDraftResult = {
  draft: SiDraft;
  approved: true;
  sent: false;
  alreadyApproved: boolean;
  hint: string;
};

/**
 * Laine approve only. Sets approved_at / approved_by.
 * Never calls spoke send(). Never sets send_requested_at.
 */
export async function inboxApproveDraft(
  db: Client,
  input: ApproveDraftInput,
): Promise<ApproveDraftResult> {
  const existing = await db.execute({
    sql: "SELECT * FROM si_drafts WHERE id = ?",
    args: [input.draftId],
  });
  if (existing.rows.length === 0) {
    throw new Error(`draft not found: ${input.draftId}`);
  }
  const draft = asDraft(existing.rows[0]!);
  if (draft.status === "cancelled" || draft.status === "rejected" || draft.status === "sent") {
    throw new Error(`cannot approve draft status=${draft.status}`);
  }
  if (draft.status === "sending") {
    throw new Error("cannot approve a draft that is already sending");
  }

  const approvedBy = (input.approvedBy ?? "laine").trim() || "laine";
  if (draft.approved_at != null) {
    return {
      draft,
      approved: true,
      sent: false,
      alreadyApproved: true,
      hint: "already approved — approved_at was left unchanged; spoke send() was not called",
    };
  }

  const now = Date.now();
  await db.execute({
    sql: `UPDATE si_drafts
          SET approved_at = ?,
              approved_by = ?,
              status = 'approved',
              review_note = COALESCE(?, review_note),
              updated_at = ?
          WHERE id = ?`,
    args: [now, approvedBy, input.note ?? null, now, draft.id],
  });
  await recordAction(db, {
    action: "draft.approved",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: {
      approved_at: now,
      approved_by: approvedBy,
      send_requested_at: draft.send_requested_at,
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
    approved: true,
    sent: false,
    alreadyApproved: false,
    hint:
      after.send_requested_at == null
        ? "approved by Laine — send_requested_at is still NULL; spoke send() was not called"
        : "approved by Laine — send still requires Montauk gmessages:send or telegram:send; spoke send() was not called",
  };
}
