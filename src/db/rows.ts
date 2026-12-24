import type { Row } from "@libsql/client";
import type { SiAccount, SiAction, SiDraft, SiInboxRule, SiMessage, SiThread } from "../schema/types.ts";

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`expected string column ${key}`);
  }
  return value;
}

function textOrNull(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new Error(`expected string|null column ${key}`);
  }
  return value;
}

function int(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`expected integer column ${key}`);
}

function intOrNull(row: Row, key: string): number | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`expected integer|null column ${key}`);
}

export function asAccount(row: Row): SiAccount {
  return {
    id: text(row, "id"),
    spoke: text(row, "spoke") as SiAccount["spoke"],
    external_account_key: text(row, "external_account_key"),
    handle: textOrNull(row, "handle"),
    display_name: textOrNull(row, "display_name"),
    status: text(row, "status") as SiAccount["status"],
    meta_json: textOrNull(row, "meta_json"),
    created_at: int(row, "created_at"),
    updated_at: int(row, "updated_at"),
  };
}

export function asThread(row: Row): SiThread {
  return {
    id: text(row, "id"),
    account_id: text(row, "account_id"),
    spoke_thread_key: text(row, "spoke_thread_key"),
    title: textOrNull(row, "title"),
    participants_json: textOrNull(row, "participants_json"),
    status: text(row, "status") as SiThread["status"],
    lane: text(row, "lane") as SiThread["lane"],
    last_inbound_at: intOrNull(row, "last_inbound_at"),
    last_outbound_at: intOrNull(row, "last_outbound_at"),
    unread_count: int(row, "unread_count"),
    tags_json: textOrNull(row, "tags_json"),
    created_at: int(row, "created_at"),
    updated_at: int(row, "updated_at"),
  };
}

export function asMessage(row: Row): SiMessage {
  return {
    id: text(row, "id"),
    thread_id: text(row, "thread_id"),
    account_id: text(row, "account_id"),
    direction: text(row, "direction") as SiMessage["direction"],
    spoke_message_key: text(row, "spoke_message_key"),
    sender_handle: textOrNull(row, "sender_handle"),
    body_text: textOrNull(row, "body_text"),
    body_html: textOrNull(row, "body_html"),
    attachments_json: textOrNull(row, "attachments_json"),
    sent_at: intOrNull(row, "sent_at"),
    received_at: intOrNull(row, "received_at"),
    draft_id: textOrNull(row, "draft_id"),
    raw_ref: textOrNull(row, "raw_ref"),
    created_at: int(row, "created_at"),
  };
}

export function asDraft(row: Row): SiDraft {
  return {
    id: text(row, "id"),
    thread_id: text(row, "thread_id"),
    account_id: text(row, "account_id"),
    in_reply_to_message_id: textOrNull(row, "in_reply_to_message_id"),
    body_text: text(row, "body_text"),
    status: text(row, "status") as SiDraft["status"],
    created_by: text(row, "created_by") as SiDraft["created_by"],
    review_note: textOrNull(row, "review_note"),
    approved_at: intOrNull(row, "approved_at"),
    approved_by: textOrNull(row, "approved_by"),
    send_requested_at: intOrNull(row, "send_requested_at"),
    spoke_send_result_json: textOrNull(row, "spoke_send_result_json"),
    created_at: int(row, "created_at"),
    updated_at: int(row, "updated_at"),
  };
}

export function asAction(row: Row): SiAction {
  return {
    id: text(row, "id"),
    action: text(row, "action"),
    entity_type: textOrNull(row, "entity_type") as SiAction["entity_type"],
    entity_id: textOrNull(row, "entity_id"),
    account_id: textOrNull(row, "account_id"),
    payload_json: textOrNull(row, "payload_json"),
    actor: text(row, "actor") as SiAction["actor"],
    created_at: int(row, "created_at"),
  };
}

export function asRule(row: Row): SiInboxRule {
  return {
    id: text(row, "id"),
    spoke: textOrNull(row, "spoke") as SiInboxRule["spoke"],
    name: text(row, "name"),
    enabled: int(row, "enabled"),
    priority: int(row, "priority"),
    match_json: text(row, "match_json"),
    action: text(row, "action") as SiInboxRule["action"],
    lane: textOrNull(row, "lane") as SiInboxRule["lane"],
    created_at: int(row, "created_at"),
    updated_at: int(row, "updated_at"),
  };
}
