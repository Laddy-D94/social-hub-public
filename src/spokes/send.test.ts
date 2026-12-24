import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inboxRequestSend } from "../inbox/request-send.ts";
import { seedPendingDraft, setupDb } from "../test/harness.ts";
import { spokeSend } from "./send.ts";

describe("spoke send stub", () => {
  it("refuses while approved_at IS NULL", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    const result = await spokeSend(draft);
    assert.equal(result.ok, false);
    assert.equal(result.refused, true);
    assert.match(result.reason, /approved_at IS NULL/);
    db.close();
  });

  it("stays TODO even after approved_at is set — and request_send never calls it", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    await db.execute({
      sql: `UPDATE si_drafts SET status = 'approved', approved_at = ?, approved_by = 'laine' WHERE id = ?`,
      args: [Date.now(), draft.id],
    });
    const after = await db.execute({
      sql: "SELECT * FROM si_drafts WHERE id = ?",
      args: [draft.id],
    });
    const approved = after.rows[0]!;
    const result = await spokeSend({
      id: String(approved.id),
      thread_id: String(approved.thread_id),
      account_id: String(approved.account_id),
      in_reply_to_message_id: approved.in_reply_to_message_id == null ? null : String(approved.in_reply_to_message_id),
      body_text: String(approved.body_text),
      status: "approved",
      created_by: "social_desk",
      review_note: null,
      approved_at: Number(approved.approved_at),
      approved_by: "laine",
      send_requested_at: approved.send_requested_at == null ? null : Number(approved.send_requested_at),
      spoke_send_result_json: null,
      created_at: Number(approved.created_at),
      updated_at: Number(approved.updated_at),
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /TODO/);

    const outbound = await db.execute(
      "SELECT COUNT(*) AS n FROM si_actions WHERE action LIKE 'outbound.%'",
    );
    assert.equal(Number(outbound.rows[0]?.n), 0);
    db.close();
  });

  it("telegram and gmessages need send_requested then Montauk", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    const telegramMissingRequest = await spokeSend(
      { ...draft, approved_at: Date.now(), approved_by: "laine", status: "approved" },
      { spoke: "telegram" },
    );
    assert.equal(telegramMissingRequest.ok, false);
    assert.equal(telegramMissingRequest.refused, true);
    assert.match(telegramMissingRequest.reason, /send_requested_at IS NULL/);

    const telegram = await spokeSend(
      {
        ...draft,
        approved_at: Date.now(),
        approved_by: "laine",
        send_requested_at: Date.now(),
        status: "approved",
      },
      { spoke: "telegram" },
    );
    assert.equal(telegram.ok, false);
    assert.equal(telegram.refused, true);
    assert.match(telegram.reason, /TELEGRAM_SEND_NEEDS_MONTAUK/);

    const missingRequest = await spokeSend(
      { ...draft, approved_at: Date.now(), approved_by: "laine", status: "approved" },
      { spoke: "gmessages" },
    );
    assert.equal(missingRequest.ok, false);
    assert.equal(missingRequest.refused, true);
    assert.match(missingRequest.reason, /send_requested_at IS NULL/);

    const needsMontauk = await spokeSend(
      {
        ...draft,
        approved_at: Date.now(),
        approved_by: "laine",
        send_requested_at: Date.now(),
        status: "approved",
      },
      { spoke: "gmessages" },
    );
    assert.equal(needsMontauk.ok, false);
    assert.equal(needsMontauk.refused, true);
    assert.match(needsMontauk.reason, /GMESSAGES_SEND_NEEDS_MONTAUK/);
    db.close();
  });
});
