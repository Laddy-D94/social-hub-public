import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createClient, type Client } from "@libsql/client";
import { applyMigrations, assertMigrationsCurrent } from "./migrate.ts";
import { createMemoryClient } from "./client.ts";

const REQUIRED_TABLES = [
  "si_accounts",
  "si_threads",
  "si_messages",
  "si_drafts",
  "si_actions",
  "si_spoke_cursors",
  "si_inbox_rules",
];

describe("migrations", () => {
  it("applies si_ tables on an in-memory libSQL database", async () => {
    const db = await createMemoryClient();
    const applied = await applyMigrations(db);
    assert.deepEqual(applied, ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"]);

    const tables = await db.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'si_%' ORDER BY name`,
    );
    const names = tables.rows.map((row) => String(row.name));
    for (const table of REQUIRED_TABLES) {
      assert.ok(names.includes(table), `missing ${table}`);
    }

    const again = await applyMigrations(db);
    assert.deepEqual(again, []);
    db.close();
  });

  it("enforces unique (spoke, external_account_key)", async () => {
    const db = await createMemoryClient();
    await applyMigrations(db);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('acc1', 'gmail', 'owner@example.com', NULL, NULL, 'active', NULL, ?, ?)`,
      args: [now, now],
    });
    await assert.rejects(
      () =>
        db.execute({
          sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
                VALUES ('acc2', 'gmail', 'owner@example.com', NULL, NULL, 'active', NULL, ?, ?)`,
          args: [now, now],
        }),
      /UNIQUE/i,
    );
    db.close();
  });

  it("enforces unique (account_id, spoke_thread_key) and (account_id, spoke_message_key)", async () => {
    const db = await createMemoryClient();
    await applyMigrations(db);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('acc1', 'x', '123', 'laine', 'Laine', 'active', NULL, ?, ?)`,
      args: [now, now],
    });
    await db.execute({
      sql: `INSERT INTO si_threads (id, account_id, spoke_thread_key, title, participants_json, status, lane, last_inbound_at, last_outbound_at, unread_count, tags_json, created_at, updated_at)
            VALUES ('thr1', 'acc1', 'conv-1', 'hi', NULL, 'open', 'social', NULL, NULL, 0, NULL, ?, ?)`,
      args: [now, now],
    });
    await assert.rejects(
      () =>
        db.execute({
          sql: `INSERT INTO si_threads (id, account_id, spoke_thread_key, title, participants_json, status, lane, last_inbound_at, last_outbound_at, unread_count, tags_json, created_at, updated_at)
                VALUES ('thr2', 'acc1', 'conv-1', 'hi', NULL, 'open', 'social', NULL, NULL, 0, NULL, ?, ?)`,
          args: [now, now],
        }),
      /UNIQUE/i,
    );
    await db.execute({
      sql: `INSERT INTO si_messages (id, thread_id, account_id, direction, spoke_message_key, sender_handle, body_text, body_html, attachments_json, sent_at, received_at, draft_id, raw_ref, created_at)
            VALUES ('msg1', 'thr1', 'acc1', 'in', 'post-1', 'alex', 'yo', NULL, NULL, NULL, ?, NULL, NULL, ?)`,
      args: [now, now],
    });
    await assert.rejects(
      () =>
        db.execute({
          sql: `INSERT INTO si_messages (id, thread_id, account_id, direction, spoke_message_key, sender_handle, body_text, body_html, attachments_json, sent_at, received_at, draft_id, raw_ref, created_at)
                VALUES ('msg2', 'thr1', 'acc1', 'in', 'post-1', 'alex', 'yo', NULL, NULL, NULL, ?, NULL, NULL, ?)`,
          args: [now, now],
        }),
      /UNIQUE/i,
    );
    db.close();
  });

  it("accepts gmessages on si_accounts CHECK (spoke already in 0001)", async () => {
    const db = await createMemoryClient();
    await applyMigrations(db);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('gm1', 'gmessages', '+15555550100', '+15555550100', NULL, 'needs_reauth', NULL, ?, ?)`,
      args: [now, now],
    });
    const row = await db.execute("SELECT spoke FROM si_accounts WHERE id = 'gm1'");
    assert.equal(row.rows[0]?.spoke, "gmessages");
    db.close();
  });

  it("accepts telegram on si_accounts CHECK (spoke already in 0001)", async () => {
    const db = await createMemoryClient();
    await applyMigrations(db);
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('tg1', 'telegram', '100000001', 'owner_tg', NULL, 'needs_reauth', NULL, ?, ?)`,
      args: [now, now],
    });
    const row = await db.execute("SELECT spoke FROM si_accounts WHERE id = 'tg1'");
    assert.equal(row.rows[0]?.spoke, "telegram");
    db.close();
  });

  it("survives two concurrent applyMigrations calls on one file database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "si-migrate-race-"));
    const url = `file:${join(dir, "social-inbox.db")}`;
    const left = createClient({ url });
    const right = createClient({ url });
    try {
      const [leftApplied, rightApplied] = await Promise.all([
        applyMigrations(left, { databaseUrl: url }),
        applyMigrations(right, { databaseUrl: url }),
      ]);
      const reported = new Set([...leftApplied, ...rightApplied]);
      assert.deepEqual([...reported].sort(), ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"]);
      const rows = await left.execute("SELECT id FROM si_schema_migrations ORDER BY id");
      assert.deepEqual(
        rows.rows.map((row) => String(row.id)),
        ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"],
      );
      await assertMigrationsCurrent(left);
      await assertMigrationsCurrent(right);
    } finally {
      left.close();
      right.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies and is idempotent on a temp file: database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "si-migrate-"));
    const url = `file:${join(dir, "social-inbox.db")}`;
    const db = createClient({ url });
    try {
      const applied = await applyMigrations(db, { databaseUrl: url });
      assert.deepEqual(applied, ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"]);
      const again = await applyMigrations(db, { databaseUrl: url });
      assert.deepEqual(again, []);
      await assertMigrationsCurrent(db);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sets PRAGMA busy_timeout when the database URL is file:", async () => {
    const dir = await mkdtemp(join(tmpdir(), "si-migrate-busy-"));
    const url = `file:${join(dir, "social-inbox.db")}`;
    const db = createClient({ url });
    try {
      const applied = await applyMigrations(db, { databaseUrl: url });
      assert.deepEqual(applied, ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"]);
      const timeout = await db.execute("PRAGMA busy_timeout");
      assert.equal(Number(timeout.rows[0]?.timeout), 5000);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("migrates remote sqld URLs without sending PRAGMA busy_timeout", async () => {
    const remoteUrls = [
      "http://127.0.0.1:18082",
      "https://example.turso.io",
      "libsql://sqld.example:18082?tls=0",
      "turso://example.turso.io",
    ];
    for (const databaseUrl of remoteUrls) {
      const sqls: string[] = [];
      const db = remoteSqldClient(sqls);
      const applied = await applyMigrations(db, { databaseUrl });
      assert.equal(
        sqls.some((sql) => /busy_timeout/i.test(sql)),
        false,
        databaseUrl,
      );
      assert.deepEqual(applied, ["0001_social_inbox.sql", "0002_seed_inbox_rules.sql"], databaseUrl);
    }
  });

  it("refuses a fresh database with run npm run migrate and does not write", async () => {
    const db = await createMemoryClient();
    try {
      await assert.rejects(() => assertMigrationsCurrent(db), /run npm run migrate/);
      const tables = await db.execute(
        "SELECT name FROM sqlite_master WHERE name = 'si_schema_migrations'",
      );
      assert.equal(tables.rows.length, 0);
    } finally {
      db.close();
    }
  });

  it("names the migration files that are not applied yet", async () => {
    const db = await createMemoryClient();
    try {
      await db.execute(
        "CREATE TABLE si_schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
      );
      await assert.rejects(() => assertMigrationsCurrent(db), /0001_social_inbox\.sql[\s\S]*run npm run migrate/);
    } finally {
      db.close();
    }
  });

  it("checks schema with a single read", async () => {
    const files = (await readdir(join(process.cwd(), "migrations")))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const sqls: string[] = [];
    const db = {
      async execute(stmt: unknown) {
        const sql = typeof stmt === "string" ? stmt : (stmt as { sql: string }).sql;
        sqls.push(sql);
        if (!/^\s*select\b/i.test(sql)) {
          throw new Error(`schema check issued a write: ${sql}`);
        }
        return { rows: files.map((id) => ({ id })) };
      },
      async executeMultiple() {
        throw new Error("executeMultiple");
      },
    } as unknown as Client;
    await assertMigrationsCurrent(db);
    assert.deepEqual(sqls, ["SELECT id FROM si_schema_migrations"]);
  });

  it("seeds placeholder job inbox rules", async () => {
    const db = await createMemoryClient();
    await applyMigrations(db);
    const rules = await db.execute("SELECT name, action, lane FROM si_inbox_rules ORDER BY name");
    const names = rules.rows.map((row) => String(row.name));
    assert.ok(names.includes("placeholder-job-usajobs"));
    assert.ok(names.includes("placeholder-job-hunter-drop"));
    db.close();
  });
});

/** sqld over HTTP rejects PRAGMA busy_timeout with SQL_PARSE_ERROR. This client never dials a server. */
function remoteSqldClient(sqls: string[]): Client {
  const rejectBusyTimeout = (sql: string): void => {
    if (/busy_timeout/i.test(sql)) {
      const err = new Error("SQL_PARSE_ERROR: unsupported statement `PRAGMA busy_timeout = 5000`");
      err.name = "LibsqlError";
      throw err;
    }
  };
  return {
    async execute(stmt: unknown) {
      const sql = sqlOf(stmt);
      sqls.push(sql);
      rejectBusyTimeout(sql);
      return { rows: [], columns: [], columnTypes: [], rowsAffected: 0 };
    },
    async batch(stmts: unknown[]) {
      const results = [];
      for (const stmt of stmts) {
        const sql = sqlOf(stmt);
        sqls.push(sql);
        rejectBusyTimeout(sql);
        const rowsAffected = /insert\s+or\s+ignore\s+into\s+si_schema_migrations/i.test(sql) ? 1 : 0;
        results.push({ rows: [], columns: [], columnTypes: [], rowsAffected });
      }
      return results;
    },
    close() {
      return undefined;
    },
  } as unknown as Client;
}

function sqlOf(stmt: unknown): string {
  return typeof stmt === "string" ? stmt : (stmt as { sql: string }).sql;
}
