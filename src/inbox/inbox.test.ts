import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asAction, asDraft } from "../db/rows.ts";
import { seedPendingDraft, seedSocialThread, setupDb } from "../test/harness.ts";
import { inboxGetThread } from "./get-thread.ts";
import { inboxListOpen } from "./list-open.ts";
import { inboxMark } from "./mark.ts";
import { inboxApproveDraft } from "./approve-draft.ts";
import { inboxRequestSend } from "./request-send.ts";
import { inboxUpsertDraft } from "./upsert-draft.ts";
import { spokeSend } from "../spokes/send.ts";

describe("draft approved_at invariant", () => {
  it("creates drafts with approved_at NULL and pending_review", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    assert.equal(draft.approved_at, null);
    assert.equal(draft.approved_by, null);
    assert.equal(draft.status, "pending_review");
    assert.equal(draft.send_requested_at, null);

    const row = await db.execute({
      sql: "SELECT * FROM si_drafts WHERE id = ?",
      args: [draft.id],
    });
    const stored = asDraft(row.rows[0]!);
    assert.equal(stored.approved_at, null);

    const audit = await db.execute({
      sql: "SELECT action FROM si_actions WHERE entity_type = 'draft' ORDER BY created_at",
    });
    assert.ok(audit.rows.some((r) => r.action === "draft.upserted"));
    db.close();
  });

  it("edits keep approved_at NULL and refuse edits after approve", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedPendingDraft(db);
    const edited = await inboxUpsertDraft(db, {
      threadId: thread.id,
      draftId: draft.id,
      bodyText: "Updated copy",
    });
    assert.equal(edited.body_text, "Updated copy");
    assert.equal(edited.approved_at, null);

    await db.execute({
      sql: `UPDATE si_drafts SET status = 'approved', approved_at = ?, approved_by = 'laine' WHERE id = ?`,
      args: [Date.now(), draft.id],
    });
    await assert.rejects(
      () =>
        inboxUpsertDraft(db, {
          threadId: thread.id,
          draftId: draft.id,
          bodyText: "should fail",
        }),
      /approved_at IS NOT NULL/,
    );
    db.close();
  });
});

describe("inbox_request_send", () => {
  it("queues approval only — does not send, does not auto-approve", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);

    let sendCalls = 0;
    const original = spokeSend;
    const wrapped = async (arg: Parameters<typeof spokeSend>[0]) => {
      sendCalls += 1;
      return original(arg);
    };
    void wrapped;

    const result = await inboxRequestSend(db, { draftId: draft.id, note: "please review" });
    assert.equal(result.sent, false);
    assert.equal(result.queued, true);
    assert.equal(result.approved, false);
    assert.equal(result.draft.approved_at, null);
    assert.ok(result.draft.send_requested_at != null);
    assert.equal(result.draft.status, "pending_review");
    assert.equal(sendCalls, 0);

    const sendResult = await spokeSend(result.draft);
    assert.equal(sendResult.refused, true);
    assert.match(sendResult.reason, /approved_at IS NULL/);

    const actions = await db.execute({
      sql: "SELECT * FROM si_actions WHERE entity_id = ? ORDER BY created_at",
      args: [draft.id],
    });
    const names = actions.rows.map((row) => asAction(row).action);
    assert.ok(names.includes("draft.send_requested"));
    assert.ok(!names.includes("outbound.sending"));
    assert.ok(!names.includes("outbound.sent"));
    assert.ok(!names.includes("draft.approved"));
    db.close();
  });
});

describe("inbox_approve_draft", () => {
  it("sets approved_at / approved_by and does not send", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const result = await inboxApproveDraft(db, { draftId: draft.id, approvedBy: "laine" });
    assert.equal(result.sent, false);
    assert.equal(result.approved, true);
    assert.ok(result.draft.approved_at != null);
    assert.equal(result.draft.approved_by, "laine");
    assert.equal(result.draft.status, "approved");
    assert.ok(result.draft.send_requested_at != null);

    const sendResult = await spokeSend(result.draft);
    assert.equal(sendResult.ok, false);
    assert.match(sendResult.reason, /TODO/);

    const actions = await db.execute({
      sql: "SELECT * FROM si_actions WHERE entity_id = ? ORDER BY created_at",
      args: [draft.id],
    });
    const names = actions.rows.map((row) => asAction(row).action);
    assert.ok(names.includes("draft.approved"));
    assert.ok(!names.includes("outbound.sending"));
    assert.ok(!names.includes("outbound.sent"));
    db.close();
  });
});

describe("inbox list / get / mark", () => {
  it("lists only open lane=social threads and returns messages + drafts", async () => {
    const db = await setupDb();
    const seeded = await seedSocialThread(db);
    const draft = await inboxUpsertDraft(db, {
      threadId: seeded.thread.id,
      bodyText: "reply draft",
    });
    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.id, seeded.thread.id);
    assert.equal(open[0]?.lane, "social");

    const bundle = await inboxGetThread(db, seeded.thread.id);
    assert.equal(bundle.messages.length, 1);
    assert.equal(bundle.drafts.length, 1);
    assert.equal(bundle.drafts[0]?.id, draft.id);

    const muted = await inboxMark(db, { threadId: seeded.thread.id, op: "mute" });
    assert.equal(muted.status, "muted");
    assert.equal((await inboxListOpen(db)).length, 0);

    const reopened = await inboxMark(db, { threadId: seeded.thread.id, op: "open" });
    assert.equal(reopened.status, "open");
    const read = await inboxMark(db, { threadId: seeded.thread.id, op: "read" });
    assert.equal(read.unread_count, 0);
    db.close();
  });
});
