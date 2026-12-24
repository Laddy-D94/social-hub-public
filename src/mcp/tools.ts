import { z } from "zod";
import type { Client } from "@libsql/client";
import { inboxGetThread } from "../inbox/get-thread.ts";
import { inboxListOpen } from "../inbox/list-open.ts";
import { inboxMark, MARK_OPS } from "../inbox/mark.ts";
import { inboxApproveDraft } from "../inbox/approve-draft.ts";
import { inboxRequestSend } from "../inbox/request-send.ts";
import { inboxUpsertDraft } from "../inbox/upsert-draft.ts";

export const inboxListOpenSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  unread_only: z.boolean().optional(),
});

export const inboxGetThreadSchema = z.object({
  thread_id: z.string().min(1),
});

export const inboxUpsertDraftSchema = z.object({
  thread_id: z.string().min(1),
  draft_id: z.string().min(1).optional(),
  body_text: z.string().min(1),
  in_reply_to_message_id: z.string().min(1).optional(),
  review_note: z.string().optional(),
});

export const inboxMarkSchema = z.object({
  thread_id: z.string().min(1),
  op: z.enum(MARK_OPS),
});

export const inboxRequestSendSchema = z.object({
  draft_id: z.string().min(1),
  note: z.string().optional(),
});

export const inboxApproveDraftSchema = z.object({
  draft_id: z.string().min(1),
  approved_by: z.string().min(1).optional(),
  note: z.string().optional(),
});

export const TOOL_CATALOG = [
  {
    name: "inbox_list_open",
    description: "List open lane=social threads (unread/recent). Desk only — job mail is excluded.",
    inputSchema: inboxListOpenSchema,
  },
  {
    name: "inbox_get_thread",
    description: "Messages + drafts for one lane=social thread.",
    inputSchema: inboxGetThreadSchema,
  },
  {
    name: "inbox_upsert_draft",
    description: "Create or edit draft text. approved_at stays NULL until Laine. Write-gated.",
    inputSchema: inboxUpsertDraftSchema,
  },
  {
    name: "inbox_mark",
    description: "mute / archive / read / open a thread. Write-gated.",
    inputSchema: inboxMarkSchema,
  },
  {
    name: "inbox_request_send",
    description:
      "Queue Laine approval only. Sets send_requested_at and records draft.send_requested. Never calls spoke send(). Never auto-approves. Write-gated.",
    inputSchema: inboxRequestSendSchema,
  },
  {
    name: "inbox_approve_draft",
    description:
      "Laine approve only. Sets approved_at/approved_by. Never calls spoke send(). Write-gated by SOCIAL_MCP_TOKEN.",
    inputSchema: inboxApproveDraftSchema,
  },
] as const;

export async function dispatchTool(
  db: Client,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  switch (name) {
    case "inbox_list_open": {
      const args = inboxListOpenSchema.parse(rawArgs ?? {});
      return inboxListOpen(db, { limit: args.limit, unreadOnly: args.unread_only });
    }
    case "inbox_get_thread": {
      const args = inboxGetThreadSchema.parse(rawArgs ?? {});
      return inboxGetThread(db, args.thread_id);
    }
    case "inbox_upsert_draft": {
      const args = inboxUpsertDraftSchema.parse(rawArgs ?? {});
      return inboxUpsertDraft(db, {
        threadId: args.thread_id,
        draftId: args.draft_id,
        bodyText: args.body_text,
        inReplyToMessageId: args.in_reply_to_message_id,
        reviewNote: args.review_note,
      });
    }
    case "inbox_mark": {
      const args = inboxMarkSchema.parse(rawArgs ?? {});
      return inboxMark(db, { threadId: args.thread_id, op: args.op });
    }
    case "inbox_request_send": {
      const args = inboxRequestSendSchema.parse(rawArgs ?? {});
      return inboxRequestSend(db, { draftId: args.draft_id, note: args.note });
    }
    case "inbox_approve_draft": {
      const args = inboxApproveDraftSchema.parse(rawArgs ?? {});
      return inboxApproveDraft(db, {
        draftId: args.draft_id,
        approvedBy: args.approved_by,
        note: args.note,
      });
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  return zodToJsonSchema(schema);
}

function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodType>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      const { json, optional } = describe(value);
      properties[key] = json;
      if (!optional) required.push(key);
    }
    return {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    };
  }
  return { type: "object" };
}

function describe(schema: z.ZodType): { json: Record<string, unknown>; optional: boolean } {
  if (schema instanceof z.ZodOptional) {
    return { json: describe(schema.unwrap() as z.ZodType).json, optional: true };
  }
  if (schema instanceof z.ZodString) {
    return { json: { type: "string" }, optional: false };
  }
  if (schema instanceof z.ZodBoolean) {
    return { json: { type: "boolean" }, optional: false };
  }
  if (schema instanceof z.ZodNumber) {
    return { json: { type: "integer" }, optional: false };
  }
  if (schema instanceof z.ZodEnum) {
    return { json: { type: "string", enum: [...schema.options] }, optional: false };
  }
  return { json: {}, optional: false };
}
