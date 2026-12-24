import { assertWriteAuthorized, requireWriteToken, type HubEnv } from "../env.ts";

export const WRITE_TOOLS = new Set([
  "inbox_upsert_draft",
  "inbox_mark",
  "inbox_request_send",
  "inbox_approve_draft",
]);

export type HeaderBag = Headers | Record<string, string | string[] | undefined>;

export function extractPresentedToken(headers: HeaderBag): string | undefined {
  const get = (name: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    const direct = headers[name] ?? headers[name.toLowerCase()];
    if (Array.isArray(direct)) return direct[0];
    return direct;
  };
  const bearer = get("authorization") ?? get("Authorization");
  if (bearer?.toLowerCase().startsWith("bearer ")) {
    return bearer.slice(7).trim();
  }
  return get("x-social-token") ?? get("X-Social-Token");
}

export function authorizeTool(
  env: HubEnv,
  toolName: string,
  presented: string | undefined,
  transport: "stdio" | "http",
): void {
  if (!WRITE_TOOLS.has(toolName)) return;
  if (transport === "stdio") {
    requireWriteToken(env);
    return;
  }
  assertWriteAuthorized(env, presented);
}
