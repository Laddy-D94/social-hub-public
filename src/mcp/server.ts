import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Client } from "@libsql/client";
import type { HubEnv } from "../env.ts";
import { SERVER_INFO } from "../health.ts";
import { authorizeTool } from "./auth.ts";
import {
  dispatchTool,
  inboxGetThreadSchema,
  inboxListOpenSchema,
  inboxMarkSchema,
  inboxApproveDraftSchema,
  inboxRequestSendSchema,
  inboxUpsertDraftSchema,
} from "./tools.ts";

export { SERVER_INFO };

export function createDeskServer(db: Client, env: HubEnv): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "inbox_list_open",
    {
      description: "List open lane=social threads (unread/recent). Desk only — job mail is excluded.",
      inputSchema: inboxListOpenSchema.shape,
    },
    async (args) => textResult(await dispatchTool(db, "inbox_list_open", args)),
  );
  server.registerTool(
    "inbox_get_thread",
    {
      description: "Messages + drafts for one lane=social thread.",
      inputSchema: inboxGetThreadSchema.shape,
    },
    async (args) => textResult(await dispatchTool(db, "inbox_get_thread", args)),
  );
  server.registerTool(
    "inbox_upsert_draft",
    {
      description: "Create or edit draft text. approved_at stays NULL until Laine. Write-gated.",
      inputSchema: inboxUpsertDraftSchema.shape,
    },
    async (args) => {
      authorizeTool(env, "inbox_upsert_draft", undefined, "stdio");
      return textResult(await dispatchTool(db, "inbox_upsert_draft", args));
    },
  );
  server.registerTool(
    "inbox_mark",
    {
      description: "mute / archive / read / open a thread. Write-gated.",
      inputSchema: inboxMarkSchema.shape,
    },
    async (args) => {
      authorizeTool(env, "inbox_mark", undefined, "stdio");
      return textResult(await dispatchTool(db, "inbox_mark", args));
    },
  );
  server.registerTool(
    "inbox_request_send",
    {
      description:
        "Queue Laine approval only. Sets send_requested_at and records draft.send_requested. Never calls spoke send(). Never auto-approves. Write-gated.",
      inputSchema: inboxRequestSendSchema.shape,
    },
    async (args) => {
      authorizeTool(env, "inbox_request_send", undefined, "stdio");
      return textResult(await dispatchTool(db, "inbox_request_send", args));
    },
  );
  server.registerTool(
    "inbox_approve_draft",
    {
      description:
        "Laine approve only. Sets approved_at/approved_by. Never calls spoke send(). Write-gated by SOCIAL_MCP_TOKEN.",
      inputSchema: inboxApproveDraftSchema.shape,
    },
    async (args) => {
      authorizeTool(env, "inbox_approve_draft", undefined, "stdio");
      return textResult(await dispatchTool(db, "inbox_approve_draft", args));
    },
  );

  return server;
}

function textResult(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
