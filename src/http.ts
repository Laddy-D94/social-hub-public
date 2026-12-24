import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHubClient, type Client } from "./db/client.ts";
import { applyMigrations } from "./db/migrate.ts";
import { readHubEnv, type HubEnv } from "./env.ts";
import {
  MCP_CORS_HEADERS,
  SERVER_INFO,
  healthPayload,
  isHealthPath,
  mcpResponse,
  mcpRoutePath,
} from "./health.ts";
import { authorizeTool, extractPresentedToken, type HeaderBag } from "./mcp/auth.ts";
import { dispatchTool, jsonSchemaOf, TOOL_CATALOG } from "./mcp/tools.ts";

export {
  MCP_CORS_HEADERS,
  SERVER_INFO,
  healthPayload,
  isHealthPath,
  mcpResponse,
  mcpRoutePath,
};

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export type McpHttpInput = {
  method: string;
  url: string;
  headers: HeaderBag;
  body: string;
};

export type McpHttpOutput = {
  status: number;
  body: unknown;
};

export async function handleMcpRequest(db: Client, env: HubEnv, input: McpHttpInput): Promise<McpHttpOutput> {
  const method = input.method.toUpperCase();
  const path = mcpRoutePath(input.url);

  if (method === "OPTIONS") {
    return { status: 204, body: null };
  }

  if (method === "GET" && isHealthPath(path)) {
    return { status: 200, body: healthPayload() };
  }

  if (method !== "POST" || (path !== "/mcp" && path !== "/")) {
    return { status: 404, body: { error: "not found" } };
  }

  let rpc: JsonRpc;
  try {
    rpc = JSON.parse(input.body) as JsonRpc;
  } catch {
    return { status: 400, body: { error: "invalid json" } };
  }

  const presented = extractPresentedToken(input.headers);
  try {
    return { status: 200, body: await dispatchRpc(db, env, rpc, presented) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const unauthorized =
      message.startsWith("unauthorized") || message.includes("fail closed") || message.includes("SOCIAL_MCP_TOKEN");
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: unauthorized ? 401 : -32000, message },
      },
    };
  }
}

export async function handleMcpHttp(
  db: Client,
  env: HubEnv,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readBody(req);
  const result = await handleMcpRequest(db, env, {
    method: req.method ?? "GET",
    url: req.url ?? "/",
    headers: req.headers,
    body,
  });
  writeJson(res, result.status, result.body);
}

export async function handleMcpFetch(db: Client, env: HubEnv, request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" || method === "OPTIONS" ? "" : await request.text();
  const result = await handleMcpRequest(db, env, {
    method,
    url: request.url,
    headers: request.headers,
    body,
  });
  return mcpResponse(result.status, result.body);
}

async function dispatchRpc(
  db: Client,
  env: HubEnv,
  rpc: JsonRpc,
  presented: string | undefined,
): Promise<unknown> {
  const id = rpc.id ?? null;
  if (rpc.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (rpc.method === "tools/list" || rpc.method === "notifications/initialized") {
    if (rpc.method === "notifications/initialized") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: TOOL_CATALOG.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: jsonSchemaOf(tool.inputSchema),
        })),
      },
    };
  }
  if (rpc.method === "tools/call") {
    const name = String(rpc.params?.name ?? "");
    const args = rpc.params?.arguments ?? {};
    authorizeTool(env, name, presented, "http");
    const result = await dispatchTool(db, name, args);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      },
    };
  }
  throw new Error(`unknown method: ${rpc.method ?? "?"}`);
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (status === 204 || body === null || body === undefined) {
    res.writeHead(status === 204 ? 204 : status, MCP_CORS_HEADERS);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...MCP_CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function main(): Promise<void> {
  const env = readHubEnv();
  const db = createHubClient(env);
  // Once per process. Request handlers do not migrate.
  await applyMigrations(db, { databaseUrl: env.databaseUrl });
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 8788);
  const server = createServer((req, res) => {
    handleMcpHttp(db, env, req, res).catch((err) => {
      writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  server.listen(port, host, () => {
    console.error(`social-hub MCP HTTP on http://${host}:${port}/mcp`);
  });
}

const invokedDirectly =
  !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
