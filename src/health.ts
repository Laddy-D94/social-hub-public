/** Health + HTTP helpers with no Turso / libsql / MCP SDK imports. Safe for Vercel cold start. */

export const SERVER_INFO = {
  name: "social-hub",
  version: "0.1.0",
};

export const MCP_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, x-social-token",
};

export function healthPayload(): { ok: true; name: string; version: string; db: "social-inbox" } {
  return { ok: true, name: SERVER_INFO.name, version: SERVER_INFO.version, db: "social-inbox" };
}

/** Strip query, trailing slash, and Vercel `/api` prefix so `/api/mcp` == `/mcp`. */
export function mcpRoutePath(url: string): string {
  let path: string;
  try {
    path = new URL(url, "http://localhost").pathname;
  } catch {
    path = (url.split("?")[0] || "/").trim() || "/";
  }
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  if (path === "/api") return "/";
  if (path.startsWith("/api/")) path = path.slice(4);
  return path || "/";
}

export function isHealthPath(path: string): boolean {
  return path === "/" || path === "/health";
}

/** Tool calls read or write the inbox. Handshake and catalog do not. */
export function mcpMethodNeedsDatabase(method: string | undefined): boolean {
  return method === "tools/call";
}

export function mcpResponse(status: number, body: unknown): Response {
  if (status === 204 || body === null || body === undefined) {
    return new Response(null, { status: status === 204 ? 204 : status, headers: MCP_CORS_HEADERS });
  }
  const payload = JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: {
      ...MCP_CORS_HEADERS,
      "content-type": "application/json; charset=utf-8",
    },
  });
}
