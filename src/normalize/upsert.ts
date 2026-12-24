import { ulid } from "ulid";
import type { Client } from "@libsql/client";
import { asAccount, asMessage, asThread } from "../db/rows.ts";
import { recordAction } from "../schema/actions.ts";
import type { Lane, SiAccount, SiMessage, SiThread } from "../schema/types.ts";
import type { CanonicalInbound } from "./canonical.ts";
import { applyRules, loadEnabledRules, type RuleDecision } from "./rules.ts";

export type NormalizeResult = {
  inserted: boolean;
  dropped: boolean;
  lane: Lane | null;
  account?: SiAccount;
  thread?: SiThread;
  message?: SiMessage;
  ruleName?: string;
};

export async function upsertCanonical(
  db: Client,
  item: CanonicalInbound,
): Promise<NormalizeResult> {
  const now = Date.now();
  const rules = await loadEnabledRules(db, item.spoke);
  const decision = applyRules(item, rules);
  const account = await upsertAccount(db, item, now);

  if (decision.kind === "drop") {
    await recordAction(db, {
      action: "rule.applied",
      actor: "spoke",
      entityType: "account",
      entityId: account.id,
      accountId: account.id,
      payload: { rule: decision.rule.name, decision: "drop", spoke_message_key: item.spokeMessageKey },
      now,
    });
    return { inserted: false, dropped: true, lane: null, account, ruleName: decision.rule.name };
  }

  const existing = await db.execute({
    sql: "SELECT * FROM si_messages WHERE account_id = ? AND spoke_message_key = ?",
    args: [account.id, item.spokeMessageKey],
  });
  if (existing.rows.length > 0) {
    const message = asMessage(existing.rows[0]!);
    const threadRow = await db.execute({
      sql: "SELECT * FROM si_threads WHERE id = ?",
      args: [message.thread_id],
    });
    return {
      inserted: false,
      dropped: false,
      lane: asThread(threadRow.rows[0]!).lane,
      account,
      thread: asThread(threadRow.rows[0]!),
      message,
    };
  }

  const thread = await upsertThread(db, account, item, decision, now);
  const messageId = ulid();
  await db.execute({
    sql: `INSERT INTO si_messages (
      id, thread_id, account_id, direction, spoke_message_key, sender_handle,
      body_text, body_html, attachments_json, sent_at, received_at, draft_id, raw_ref, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    args: [
      messageId,
      thread.id,
      account.id,
      item.direction,
      item.spokeMessageKey,
      item.senderHandle ?? null,
      item.bodyText ?? null,
      item.bodyHtml ?? null,
      item.attachments ? JSON.stringify(item.attachments) : null,
      item.sentAt ?? null,
      item.receivedAt ?? null,
      item.rawRef ?? null,
      now,
    ],
  });

  if (item.direction === "in") {
    const unreadBump = thread.status === "open" && decision.lane === "social" ? 1 : 0;
    await db.execute({
      sql: `UPDATE si_threads
            SET last_inbound_at = ?,
                unread_count = unread_count + ?,
                updated_at = ?
            WHERE id = ?`,
      args: [item.receivedAt ?? now, unreadBump, now, thread.id],
    });
  } else {
    await db.execute({
      sql: "UPDATE si_threads SET last_outbound_at = ?, updated_at = ? WHERE id = ?",
      args: [item.sentAt ?? now, now, thread.id],
    });
  }

  await recordAction(db, {
    action: "inbound.received",
    actor: "spoke",
    entityType: "message",
    entityId: messageId,
    accountId: account.id,
    payload: {
      spoke: item.spoke,
      spoke_message_key: item.spokeMessageKey,
      direction: item.direction,
    },
    now,
  });

  if (decision.rule) {
    await recordAction(db, {
      action: "rule.applied",
      actor: "spoke",
      entityType: "thread",
      entityId: thread.id,
      accountId: account.id,
      payload: { rule: decision.rule.name, decision: "lane", lane: decision.lane },
      now,
    });
  }

  const messageRow = await db.execute({
    sql: "SELECT * FROM si_messages WHERE id = ?",
    args: [messageId],
  });
  const threadRow = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [thread.id],
  });
  return {
    inserted: true,
    dropped: false,
    lane: decision.lane,
    account,
    thread: asThread(threadRow.rows[0]!),
    message: asMessage(messageRow.rows[0]!),
    ruleName: decision.rule?.name,
  };
}

async function upsertAccount(db: Client, item: CanonicalInbound, now: number): Promise<SiAccount> {
  const found = await db.execute({
    sql: "SELECT * FROM si_accounts WHERE spoke = ? AND external_account_key = ?",
    args: [item.spoke, item.externalAccountKey],
  });
  if (found.rows.length > 0) {
    const account = asAccount(found.rows[0]!);
    await db.execute({
      sql: `UPDATE si_accounts
            SET handle = COALESCE(?, handle),
                display_name = COALESCE(?, display_name),
                updated_at = ?
            WHERE id = ?`,
      args: [item.accountHandle ?? null, item.accountDisplayName ?? null, now, account.id],
    });
    const after = await db.execute({
      sql: "SELECT * FROM si_accounts WHERE id = ?",
      args: [account.id],
    });
    return asAccount(after.rows[0]!);
  }

  const id = ulid();
  await db.execute({
    sql: `INSERT INTO si_accounts (
      id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
    args: [
      id,
      item.spoke,
      item.externalAccountKey,
      item.accountHandle ?? null,
      item.accountDisplayName ?? null,
      now,
      now,
    ],
  });
  await recordAction(db, {
    action: "account.connected",
    actor: "spoke",
    entityType: "account",
    entityId: id,
    accountId: id,
    payload: { spoke: item.spoke, external_account_key: item.externalAccountKey },
    now,
  });
  const after = await db.execute({
    sql: "SELECT * FROM si_accounts WHERE id = ?",
    args: [id],
  });
  return asAccount(after.rows[0]!);
}

async function upsertThread(
  db: Client,
  account: SiAccount,
  item: CanonicalInbound,
  decision: Extract<RuleDecision, { kind: "keep" }>,
  now: number,
): Promise<SiThread> {
  const found = await db.execute({
    sql: "SELECT * FROM si_threads WHERE account_id = ? AND spoke_thread_key = ?",
    args: [account.id, item.spokeThreadKey],
  });
  if (found.rows.length > 0) {
    const thread = asThread(found.rows[0]!);
    const lane = thread.lane === "social" ? decision.lane : thread.lane;
    await db.execute({
      sql: `UPDATE si_threads
            SET title = COALESCE(?, title),
                participants_json = COALESCE(?, participants_json),
                lane = ?,
                updated_at = ?
            WHERE id = ?`,
      args: [
        item.title ?? null,
        item.participants.length ? JSON.stringify(item.participants) : null,
        lane,
        now,
        thread.id,
      ],
    });
    const after = await db.execute({
      sql: "SELECT * FROM si_threads WHERE id = ?",
      args: [thread.id],
    });
    return asThread(after.rows[0]!);
  }

  const id = ulid();
  await db.execute({
    sql: `INSERT INTO si_threads (
      id, account_id, spoke_thread_key, title, participants_json, status, lane,
      last_inbound_at, last_outbound_at, unread_count, tags_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'open', ?, NULL, NULL, 0, NULL, ?, ?)`,
    args: [
      id,
      account.id,
      item.spokeThreadKey,
      item.title ?? null,
      item.participants.length ? JSON.stringify(item.participants) : null,
      decision.lane,
      now,
      now,
    ],
  });
  const after = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [id],
  });
  return asThread(after.rows[0]!);
}
