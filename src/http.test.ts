import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Client } from "@libsql/client";
import { normalizeDatabaseUrl } from "./db/client.ts";
import {
  handleMcpFetch,
  handleMcpRequest,
  healthPayload,
  isHealthPath,
  mcpRoutePath,
} from "./http.ts";
import { setupDb } from "./test/harness.ts";
import { handleVercelRequest, loadHub, resetHubCacheForTests } from "./vercel.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const env = { databaseUrl: "file:test", socialMcpToken: "desk-write-token" };

describe("turso URL normalize", () => {
  it("rewrites turso:// to libsql:// and leaves other URLs alone", () => {
    assert.equal(normalizeDatabaseUrl("turso://social-inbox.example.turso.io"), "libsql://social-inbox.example.turso.io");
    assert.equal(normalizeDatabaseUrl("TURSO://db.turso.io"), "libsql://db.turso.io");
    assert.equal(normalizeDatabaseUrl("libsql://already.turso.io"), "libsql://already.turso.io");
    assert.equal(normalizeDatabaseUrl("file:./data/social-inbox.db"), "file:./data/social-inbox.db");
    assert.equal(normalizeDatabaseUrl("  turso://x.turso.io  "), "libsql://x.turso.io");
  });
});

describe("mcpRoutePath", () => {
  it("strips query, trailing slash, and Vercel /api prefix", () => {
    assert.equal(mcpRoutePath("/mcp"), "/mcp");
    assert.equal(mcpRoutePath("/mcp?x=1"), "/mcp");
    assert.equal(mcpRoutePath("/mcp/"), "/mcp");
    assert.equal(mcpRoutePath("/api/mcp"), "/mcp");
    assert.equal(mcpRoutePath("/api/health"), "/health");
    assert.equal(mcpRoutePath("/api"), "/");
    assert.equal(mcpRoutePath("https://example.vercel.app/api/mcp"), "/mcp");
    assert.equal(mcpRoutePath("/health"), "/health");
    assert.ok(isHealthPath("/"));
    assert.ok(isHealthPath("/health"));
    assert.ok(!isHealthPath("/mcp"));
  });
});

describe("handleMcpRequest", () => {
  it("serves health JSON on GET / and /health", async () => {
    const db = await setupDb();
    const expected = healthPayload();
    const root = await handleMcpRequest(db, env, { method: "GET", url: "/", headers: {}, body: "" });
    const health = await handleMcpRequest(db, env, { method: "GET", url: "/health", headers: {}, body: "" });
    const viaApi = await handleMcpRequest(db, env, { method: "GET", url: "/api/health", headers: {}, body: "" });
    assert.deepEqual(root, { status: 200, body: expected });
    assert.deepEqual(health, { status: 200, body: expected });
    assert.deepEqual(viaApi, { status: 200, body: expected });
    assert.equal(expected.db, "social-inbox");
    db.close();
  });

  it("answers initialize, tools/list, and a read tools/call", async () => {
    const db = await setupDb();
    const init = await handleMcpRequest(db, env, {
      method: "POST",
      url: "/mcp",
      headers: {},
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(init.status, 200);
    const initBody = init.body as { result: { serverInfo: { name: string } } };
    assert.equal(initBody.result.serverInfo.name, "social-hub");

    const listed = await handleMcpRequest(db, env, {
      method: "POST",
      url: "/api/mcp",
      headers: {},
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listedBody = listed.body as { result: { tools: Array<{ name: string }> } };
    const names = listedBody.result.tools.map((tool) => tool.name);
    assert.ok(names.includes("inbox_list_open"));
    assert.ok(names.includes("inbox_request_send"));
    assert.ok(names.includes("inbox_approve_draft"));

    const called = await handleMcpRequest(db, env, {
      method: "POST",
      url: "/mcp",
      headers: {},
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "inbox_list_open", arguments: {} },
      }),
    });
    assert.equal(called.status, 200);
    const calledBody = called.body as { result: { content: Array<{ text: string }> }; error?: unknown };
    assert.equal(calledBody.error, undefined);
    const payload = JSON.parse(calledBody.result.content[0].text) as unknown;
    assert.ok(Array.isArray(payload));
    db.close();
  });

  it("fail-closes writes without SOCIAL_MCP_TOKEN and 404s unknown routes", async () => {
    const db = await setupDb();
    const denied = await handleMcpRequest(db, env, {
      method: "POST",
      url: "/mcp",
      headers: {},
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "inbox_mark", arguments: { thread_id: "x", op: "read" } },
      }),
    });
    const deniedBody = denied.body as { error: { code: number; message: string } };
    assert.equal(deniedBody.error.code, 401);

    const missing = await handleMcpRequest(db, env, { method: "POST", url: "/nope", headers: {}, body: "{}" });
    assert.equal(missing.status, 404);

    const badJson = await handleMcpRequest(db, env, { method: "POST", url: "/mcp", headers: {}, body: "not-json" });
    assert.equal(badJson.status, 400);
    db.close();
  });
});

describe("Vercel fetch adapter", () => {
  it("GET / and /health work without Turso env (first-deploy probe)", async () => {
    for (const url of [
      "https://example.vercel.app/health",
      "https://example.vercel.app/",
      "https://example.vercel.app/api/health",
    ]) {
      const res = await handleVercelRequest(new Request(url));
      assert.equal(res.status, 200, url);
      const body = (await res.json()) as { ok: boolean; name: string; db: string };
      assert.equal(body.ok, true);
      assert.equal(body.name, "social-hub");
      assert.equal(body.db, "social-inbox");
    }
  });

  it("GET /health does not call createHubClient / loadHub", async () => {
    let loads = 0;
    const res = await handleVercelRequest(new Request("https://example.vercel.app/health"), {
      loadHub: async () => {
        loads += 1;
        throw new Error("createHubClient/loadHub must not run on health");
      },
    });
    assert.equal(res.status, 200);
    assert.equal(loads, 0);
    const rootRes = await handleVercelRequest(new Request("https://example.vercel.app/"), {
      loadHub: async () => {
        loads += 1;
        throw new Error("createHubClient/loadHub must not run on GET /");
      },
    });
    assert.equal(rootRes.status, 200);
    assert.equal(loads, 0);
  });

  it("health module and api entries never import .ts or Turso", () => {
    const health = readFileSync(join(root, "src/health.ts"), "utf8");
    assert.equal(health.includes("createHubClient"), false);
    assert.equal(health.includes("@libsql"), false);
    assert.equal(health.includes("readHubEnv"), false);
    assert.equal(health.includes("TURSO"), false);

    const index = readFileSync(join(root, "api/index.ts"), "utf8");
    const catchAll = readFileSync(join(root, "api/[...path].ts"), "utf8");
    for (const [name, src] of [
      ["api/index.ts", index],
      ["api/[...path].ts", catchAll],
    ] as const) {
      assert.equal(/\sfrom\s+["'][^"']+\.ts["']/.test(src), false, `${name} must not import .ts`);
      assert.match(src, /from\s+["']\.\.\/src\/vercel-node\.js["']/);
    }
  });

  it("handleMcpFetch serves initialize over a Web Request", async () => {
    const db = await setupDb();
    const res = await handleMcpFetch(
      db,
      env,
      new Request("https://example.vercel.app/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(body.result.serverInfo.name, "social-hub");
    db.close();
  });

  it("initialize and tools/list do not call loadHub", async () => {
    let loads = 0;
    const loadHub = async () => {
      loads += 1;
      throw new Error("loadHub must not run on initialize or tools/list");
    };
    for (const method of ["initialize", "tools/list", "notifications/initialized"]) {
      const res = await handleVercelRequest(
        new Request("https://example.vercel.app/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
        }),
        { loadHub },
      );
      assert.equal(res.status, 200, method);
      const body = (await res.json()) as { error?: { message: string }; result?: unknown };
      assert.equal(body.error, undefined, method);
      assert.ok(body.result, method);
    }
    assert.equal(loads, 0);
  });
});

describe("MCP database boundary", () => {
  it("initialize and tools/list do not execute on the client", async () => {
    const { client, calls } = spyClient();
    for (const method of ["initialize", "tools/list"]) {
      const result = await handleMcpRequest(client, env, {
        method: "POST",
        url: "/mcp",
        headers: {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      });
      assert.equal(result.status, 200, method);
      const body = result.body as { error?: unknown; result?: unknown };
      assert.equal(body.error, undefined, method);
      assert.ok(body.result, method);
    }
    assert.deepEqual(calls, []);
  });

  it("tools/call is the path that touches the client", async () => {
    const { client, calls } = spyClient();
    const result = await handleMcpRequest(client, env, {
      method: "POST",
      url: "/mcp",
      headers: { authorization: "Bearer desk-write-token" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "inbox_list_open", arguments: {} },
      }),
    });
    const body = result.body as { error?: { message: string } };
    assert.match(body.error?.message ?? "", /db\./);
    assert.ok(calls.includes("execute"));
    assert.equal(calls.includes("executeMultiple"), false);
  });

  it("loadHub does not apply migrations or write schema", async () => {
    const dir = await mkdtemp(join(tmpdir(), "si-loadhub-"));
    const dbPath = join(dir, "social-inbox.db");
    const previous = {
      LIBSQL_URL: process.env.LIBSQL_URL,
      TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
      LIBSQL_AUTH_TOKEN: process.env.LIBSQL_AUTH_TOKEN,
      TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
    };
    delete process.env.LIBSQL_URL;
    delete process.env.LIBSQL_AUTH_TOKEN;
    delete process.env.TURSO_AUTH_TOKEN;
    process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
    try {
      resetHubCacheForTests();
      const { db } = await loadHub();
      const tables = await db.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'si_%' ORDER BY name",
      );
      assert.deepEqual(tables.rows, []);
      db.close();
    } finally {
      resetHubCacheForTests();
      restoreEnv(previous);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("poll, send, and normalize CLIs do not apply migrations", () => {
    const mustNotMigrate = [
      "src/vercel.ts",
      "src/spokes/telegram/poll-cli.ts",
      "src/spokes/telegram/send-cli.ts",
      "src/spokes/gmessages/poll-cli.ts",
      "src/spokes/gmessages/send-cli.ts",
      "src/normalize/cli.ts",
    ];
    for (const rel of mustNotMigrate) {
      const src = readFileSync(join(root, rel), "utf8");
      assert.equal(src.includes("applyMigrations"), false, rel);
    }
    for (const rel of ["src/http.ts", "src/index.ts", "src/db/migrate.ts"]) {
      const src = readFileSync(join(root, rel), "utf8");
      assert.match(src, /applyMigrations/, rel);
    }
  });
});

function spyClient(): { client: Client; calls: string[] } {
  const calls: string[] = [];
  const client = new Proxy({} as Client, {
    get(_target, prop) {
      if (prop === "close") return () => undefined;
      if (typeof prop !== "string") return undefined;
      return () => {
        calls.push(prop);
        throw new Error(`db.${prop} must not run`);
      };
    },
  });
  return { client, calls };
}

function restoreEnv(previous: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
