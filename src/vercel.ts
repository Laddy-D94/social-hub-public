import type { Client } from "./db/client.ts";
import type { HubEnv } from "./env.ts";
import {
  healthPayload,
  isHealthPath,
  mcpMethodNeedsDatabase,
  mcpResponse,
  mcpRoutePath,
} from "./health.ts";

export type HubLoader = () => Promise<{ db: Client; env: HubEnv }>;

let hubPromise: Promise<{ db: Client; env: HubEnv }> | undefined;

/**
 * Opens the libSQL client. Does not migrate.
 * Health, initialize, and tools/list do not call this.
 * Imports stay inside the function so those paths do not load @libsql.
 */
export async function loadHub(): Promise<{ db: Client; env: HubEnv }> {
  if (!hubPromise) {
    hubPromise = (async () => {
      const { readHubEnv } = await import("./env.ts");
      const { createHubClient } = await import("./db/client.ts");
      const env = readHubEnv();
      const db = createHubClient(env);
      return { db, env };
    })();
    hubPromise.catch(() => {
      hubPromise = undefined;
    });
  }
  return hubPromise;
}

/** Test-only. Drops the cached client so a later loadHub opens a new database. */
export function resetHubCacheForTests(): void {
  hubPromise = undefined;
}

/** Vercel serverless entry. Health does not import or open libSQL. */
export async function handleVercelRequest(
  request: Request,
  options?: { loadHub?: HubLoader },
): Promise<Response> {
  const method = request.method.toUpperCase();
  const path = mcpRoutePath(request.url);

  if (method === "OPTIONS") {
    return mcpResponse(204, null);
  }
  if ((method === "GET" || method === "HEAD") && isHealthPath(path)) {
    return mcpResponse(200, healthPayload());
  }

  const bodyText = method === "GET" || method === "HEAD" ? "" : await request.text();
  const isMcpPost = method === "POST" && (path === "/mcp" || path === "/");
  let rpcMethod: string | undefined;
  if (isMcpPost) {
    try {
      const rpc = JSON.parse(bodyText) as { method?: unknown };
      rpcMethod = typeof rpc.method === "string" ? rpc.method : undefined;
    } catch {
      return mcpResponse(400, { error: "invalid json" });
    }
  }

  try {
    const { handleMcpRequest } = await import("./http.ts");
    const input = {
      method,
      url: request.url,
      headers: request.headers,
      body: bodyText,
    };
    const needsDb = isMcpPost && mcpMethodNeedsDatabase(rpcMethod);
    const loaded = needsDb
      ? await (options?.loadHub ?? loadHub)()
      : { db: closedClient(), env: closedEnv() };
    const result = await handleMcpRequest(loaded.db, loaded.env, input);
    return mcpResponse(result.status, result.body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return mcpResponse(500, { error: message });
  }
}

function closedEnv(): HubEnv {
  return { databaseUrl: "file::memory:" };
}

function closedClient(): Client {
  return new Proxy({} as Client, {
    get(_target, prop) {
      if (prop === "close") return () => undefined;
      throw new Error(`database client used during ${String(prop)}`);
    },
  });
}
